import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MediaDefaults } from "../src/config/environment.js";
import { UpstreamError } from "../src/http/errors.js";
import { systemClock } from "../src/state/clock.js";
import { createDownloadClaims } from "../src/state/download-claims.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import { addTitle } from "../src/tools/media/add.js";
import type { MediaContext } from "../src/tools/media/context.js";
import { findTitles } from "../src/tools/media/find.js";
import type { AddResult } from "../src/tools/media/schemas.js";
import { searchAgain } from "../src/tools/media/search-again.js";
import { fixturePathFor, loadFixture } from "./support/fixtures.js";
import {
  type LidarrInstance,
  type LidarrRequest,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext } from "./support/media.js";
import { createTestToolContext, fixtureRoot } from "./support/tool-context.js";

/**
 * `media_find` and `media_add` for music against the loopback Lidarr.
 *
 * Every request reaches a loopback double that starts with the recorded
 * Lidarr 3.1.6.5079 library and lookups and applies the writes it accepts, so
 * a test asserts both what was sent and what the library holds afterwards.
 * The states no recorded instance held — an artist whose add options are
 * still pending, an album held unmonitored, two album candidates of one new
 * artist, a failed command, an answer naming a secret — are built inline from
 * recorded records and named where they are built.
 */

type Row = Record<string, unknown>;

/** A recorded album candidate whose artist the library does not hold, and that artist. */
const newAlbum = "00000000-0000-4000-8000-000000000004";
const newAlbumArtist = "00000000-0000-4000-8000-000000000006";
/** Another recorded album candidate, of another artist the library does not hold. */
const otherNewAlbum = "00000000-0000-4000-8000-000000000007";
/** A recorded artist candidate the library does not hold. */
const newArtist = "00000000-0000-4000-8000-000000000002";
/** The recorded album 63, held monitored under the recorded artist 17. */
const heldAlbumId = 63;
const heldAlbum = "00000000-0000-4000-8000-000000000001";
const heldArtistId = 17;

/** One quality profile named for each music kind, since the instance has several. */
const defaults = {
  movie: {},
  series: {},
  artist: { qualityProfile: "Any" },
  album: { qualityProfile: "Any" },
} as MediaDefaults;

let lidarr: LidarrInstance;
let state: WorkflowState;
let context: MediaContext;

function mediaContext(configured: MediaDefaults = defaults): MediaContext {
  return createMediaContext(
    { fetch: globalThis.fetch },
    configured,
    lidarrInstanceEnvironment(lidarr),
    {
      claims: createDownloadClaims(),
      clock: systemClock,
      titleLocks: state.titleLocks,
    },
  );
}

beforeEach(async () => {
  lidarr = await startLidarrInstance();
  state = createWorkflowState();
  context = mediaContext();
});

afterEach(async () => {
  await lidarr.close();
});

function add(kind: "artist" | "album", id: string, on: MediaContext = context) {
  return addTitle(on, kind === "artist" ? { kind, id, albums: "all" } : { kind, id });
}

function sent(method: string, route: string | RegExp): readonly LidarrRequest[] {
  return lidarr.requests.filter(
    (request) =>
      request.method === method &&
      (typeof route === "string" ? request.route === route : route.test(request.route)),
  );
}

function writesSince(from: number): readonly LidarrRequest[] {
  return lidarr.requests.slice(from).filter((request) => request.method !== "GET");
}

function bodyOf(request: LidarrRequest | undefined): Row {
  if (request === undefined || typeof request.body !== "object" || request.body === null) {
    throw new Error("Expected a request with a body");
  }
  return request.body as Row;
}

function artistsBy(musicBrainzId: string): readonly Row[] {
  return lidarr.artists().filter((artist) => artist.foreignArtistId === musicBrainzId);
}

function heldBy(musicBrainzId: string): Row {
  const [artist, ...more] = artistsBy(musicBrainzId);
  if (artist === undefined || more.length > 0) {
    throw new Error(`The library holds no single artist ${musicBrainzId}`);
  }
  return artist;
}

function codes(result: AddResult): readonly string[] {
  return result.errors.map((error) => error.code);
}

/** Two recorded album candidates made to name one new artist: an unobserved state. */
async function twoAlbumsOfOneNewArtist(): Promise<void> {
  const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
    .body as Row[];
  const first = recorded.find((record) => record.foreignAlbumId === newAlbum);
  lidarr.queueAlbumCandidates([
    recorded.map((record) =>
      record.foreignAlbumId === otherNewAlbum ? { ...record, artist: first?.artist } : record,
    ),
  ]);
}

describe("music ids carrying a configured key", () => {
  // Another application's key, with a hidden character, reads as the final
  // group of this recorded candidate's id.
  function configured(id: string): MediaContext {
    return createMediaContext({ fetch }, defaults, {
      ...lidarrInstanceEnvironment(lidarr),
      RADARR_URL: "https://radarr.example.invalid",
      RADARR_API_KEY: `${id.slice(-12, -6)}\u200b${id.slice(-6)}`,
    });
  }

  const candidates = [
    ["artist", newArtist],
    ["album", newAlbum],
  ] as const;

  it.each(candidates)("drops the %s before checking membership", async (kind, id) => {
    const found = await findTitles(configured(id), { text: id, kind });
    expect(found.errors).toEqual([]);
    expect(found.titles).toEqual([]);
    expect(sent("GET", kind)).toEqual([]);
  });

  it.each(candidates)("refuses an add of the %s before contacting the source", async (kind, id) => {
    const result = await add(kind, id, configured(id));
    expect(codes(result)).toEqual(["invalid_input"]);
    expect(JSON.stringify(result)).not.toContain(id.slice(-12));
    expect(lidarr.requests).toEqual([]);
  });

  it("keeps the other results of a name search", async () => {
    const found = await findTitles(configured(newAlbum), { text: "Example", kind: "album" });
    expect(found.errors).toEqual([]);
    expect(found.titles.map((title) => title.id)).toContain(heldAlbum);
    expect(JSON.stringify(found)).not.toContain(newAlbum.slice(-12));
  });
});

describe("finding music", () => {
  it("withholds a normalized key in a held album title across find and add", async () => {
    const configured = createMediaContext({ fetch }, defaults, {
      ...lidarrInstanceEnvironment(lidarr),
      RADARR_URL: "https://radarr.example.invalid",
      RADARR_API_KEY: "dead\u200bbeef",
    });
    lidarr.patchAlbum(heldAlbumId, { title: "Example deadbeef Album" });
    const found = await findTitles(configured, { text: heldAlbum, kind: "album" });
    const added = await add("album", heldAlbum, configured);
    expect(found.errors).toEqual([]);
    expect(found.titles).toEqual([]);
    expect(added.outcome).toBe("already_in_library");
    expect(added.title).toBeUndefined();
    expect(writesSince(0)).toEqual([]);
  });

  it("searches each music kind by name through its own lookup, naming an album with its artist", async () => {
    for (const kind of ["artist", "album"] as const) {
      const before = lidarr.requests.length;
      const result = await findTitles(context, { text: "Example", kind });

      expect(result.errors).toEqual([]);
      expect(result.titles.length).toBeGreaterThan(0);
      expect(result.titles.every((title) => title.kind === kind)).toBe(true);
      const lookups = lidarr.requests
        .slice(before)
        .filter((request) => request.route.endsWith("/lookup"));
      expect(lookups.map((request) => [request.route, request.query.term])).toEqual([
        [`${kind}/lookup`, "Example"],
      ]);
    }
    const albums = await findTitles(context, { text: "Example", kind: "album" });
    expect(albums.titles.find((title) => title.id === newAlbum)?.title).toBe(
      "Example Title 4 – Example Title 3",
    );
  });

  it("asks for a MusicBrainz id with lidarr:<id>, in its one lower-case form", async () => {
    const before = lidarr.requests.length;
    const result = await findTitles(context, {
      text: ` ${heldAlbum.toUpperCase()} `,
      kind: "album",
    });

    expect(lidarr.requests.slice(before).map((request) => request.query.term)).toContain(
      `lidarr:${heldAlbum}`,
    );
    expect(result.titles).toEqual([
      expect.objectContaining({ kind: "album", id: heldAlbum, in_library: true }),
    ]);
    // An album held unmonitored is not in the library: being after it is.
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    const unmonitored = await findTitles(context, { text: heldAlbum, kind: "album" });
    expect(unmonitored.titles[0]?.in_library).toBe(false);
  });

  it("searches both configured music kinds when no kind is named", async () => {
    const result = await findTitles(context, { text: "Example" });
    expect([...new Set(result.titles.map((title) => title.kind))]).toEqual(["artist", "album"]);
    expect(sent("GET", "artist/lookup")).toHaveLength(1);
    expect(sent("GET", "album/lookup")).toHaveLength(1);
  });
});

describe("adding an artist", () => {
  it("adds it monitored with every album, the metadata profile other than the reserved one, and a search", async () => {
    const result = await add("artist", newArtist);

    expect(codes(result)).toEqual([]);
    expect(result).toMatchObject({ kind: "artist", id: newArtist, outcome: "added" });
    expect(result.resolution).toBeUndefined();
    const [posted, ...more] = sent("POST", "artist");
    expect(more).toEqual([]);
    expect(bodyOf(posted)).toMatchObject({
      foreignArtistId: newArtist,
      qualityProfileId: 1,
      metadataProfileId: 1,
      rootFolderPath: "/media/example/example-1/example-2",
      monitored: true,
      monitorNewItems: "all",
      addOptions: {
        monitor: "all",
        albumsToMonitor: [],
        monitored: true,
        searchForMissingAlbums: true,
      },
    });

    const before = lidarr.requests.length;
    expect((await add("artist", newArtist)).outcome).toBe("already_in_library");
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses the default metadata profile when it cannot be told, and a configured one the instance lacks", async () => {
    // Two profiles besides the reserved one: an unobserved state.
    lidarr.replaceConfiguration("metadataprofile", [
      { id: 1, name: "Standard" },
      { id: 2, name: "None" },
      { id: 3, name: "Example" },
    ]);
    const ambiguous = await add("artist", newArtist);
    expect(codes(ambiguous)).toEqual(["deployment_configuration"]);
    expect(ambiguous.errors[0]?.message).toContain("several metadata profiles");

    const unknown = await add(
      "artist",
      newArtist,
      mediaContext({
        ...defaults,
        artist: { qualityProfile: "Any", metadataProfile: "Gone" },
      } as MediaDefaults),
    );
    expect(codes(unknown)).toEqual(["deployment_configuration"]);

    const configured = await add(
      "artist",
      newArtist,
      mediaContext({
        ...defaults,
        artist: { qualityProfile: "Any", metadataProfile: "Example" },
      } as MediaDefaults),
    );
    expect(configured.outcome).toBe("added");
    expect(bodyOf(sent("POST", "artist")[0]).metadataProfileId).toBe(3);
    expect(writesSince(0)).toHaveLength(1);
  });
});

describe("adding an album", () => {
  it("adds it with its new artist, monitoring only that album through the artist's first scan", async () => {
    // The album's id as the source writes it, padded and upper-cased: an
    // unobserved state built from the recorded candidate.
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Row[];
    lidarr.queueAlbumCandidates([
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum
          ? { ...record, foreignAlbumId: ` ${newAlbum.toUpperCase()} ` }
          : record,
      ),
    ]);

    const result = await add("album", newAlbum);

    expect(codes(result)).toEqual([]);
    expect(result).toMatchObject({ kind: "album", id: newAlbum, outcome: "added" });
    // Named with its artist, as a find names it.
    expect(result.title).toBe("Example Title 4 – Example Title 3");
    const [posted, ...more] = sent("POST", "album");
    expect(more).toEqual([]);
    expect(sent("POST", "artist")).toEqual([]);
    const body = bodyOf(posted);
    expect(body).toMatchObject({
      monitored: true,
      addOptions: { searchForNewAlbum: true },
      artist: {
        foreignArtistId: newAlbumArtist,
        qualityProfileId: 1,
        metadataProfileId: 2,
        monitored: true,
        monitorNewItems: "none",
        addOptions: { monitor: "all", albumsToMonitor: [newAlbum], monitored: true },
      },
    });
    expect(JSON.stringify(body)).not.toContain('"monitor":"none"');

    // The first scan applies the add options: the album stays monitored.
    const artist = heldBy(newAlbumArtist);
    lidarr.scan(Number(artist.id));
    expect(artist.addOptions).toBeUndefined();
    expect(lidarr.albums().find((album) => album.foreignAlbumId === newAlbum)?.monitored).toBe(
      true,
    );

    // Added, the album is in the library: a repeat sends nothing.
    const before = lidarr.requests.length;
    expect((await add("album", newAlbum)).outcome).toBe("already_in_library");
    expect(writesSince(before)).toEqual([]);
  });

  it("adds a second album under the artist the first created, reading no default and changing nothing about the artist", async () => {
    await twoAlbumsOfOneNewArtist();
    expect((await add("album", newAlbum)).outcome).toBe("added");
    const artist = heldBy(newAlbumArtist);

    // Before the first add's options are applied, the second is refused —
    // whatever the artist's refresh is doing — and sends nothing.
    for (const status of ["queued", "started", "failed"]) {
      lidarr.replaceCommands([
        { id: 1, name: "RefreshArtist", status, body: { artistId: artist.id } },
      ]);
      const before = lidarr.requests.length;
      const refused = await add("album", otherNewAlbum);
      expect(codes(refused), status).toEqual(["conflict"]);
      expect(writesSince(before), status).toEqual([]);
    }

    lidarr.scan(Number(artist.id));
    const settled = structuredClone(artist);
    // A stale album root folder: the second add must not read it.
    const stale = mediaContext({
      ...defaults,
      album: { qualityProfile: "Gone", rootFolder: "/media/example/gone" },
    } as MediaDefaults);
    const before = lidarr.requests.length;
    const second = await add("album", otherNewAlbum, stale);

    expect(codes(second)).toEqual([]);
    expect(second.outcome).toBe("added");
    const reads = lidarr.requests.slice(before).map((request) => request.route);
    for (const route of ["rootfolder", "qualityprofile", "metadataprofile"]) {
      expect(reads, route).not.toContain(route);
    }
    const posted = bodyOf(sent("POST", "album")[1]);
    expect(posted.foreignAlbumId).toBe(otherNewAlbum);
    expect(posted.artist).toEqual(settled);
    expect(artistsBy(newAlbumArtist)).toEqual([settled]);
    expect(sent("POST", "artist")).toEqual([]);
  });

  it("monitors and searches for an album the library holds unmonitored, and nothing else", async () => {
    // The recorded album held unmonitored, under its artist made unmonitored
    // too: an unobserved state.
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    const artist = lidarr.artists().find((record) => record.id === heldArtistId);
    if (artist === undefined) {
      throw new Error("Expected the recorded artist");
    }
    artist.monitored = false;

    // While the artist's own add is pending, nothing is sent.
    lidarr.rearm(heldArtistId);
    expect(codes(await add("album", heldAlbum))).toEqual(["conflict"]);
    expect(writesSince(0)).toEqual([]);

    lidarr.settle(heldArtistId);
    const result = await add("album", heldAlbum);

    expect(codes(result)).toEqual([]);
    expect(result.outcome).toBe("added");
    expect(result.warnings).toEqual([
      "its artist is not monitored, so no search for it runs until the artist is, and it has to be searched for again then",
    ]);
    expect(writesSince(0).map((write) => [write.method, write.route, write.body])).toEqual([
      ["PUT", "album/monitor", { albumIds: [heldAlbumId], monitored: true }],
      [
        "POST",
        "command",
        expect.objectContaining({ name: "AlbumSearch", albumIds: [heldAlbumId] }),
      ],
    ]);
    expect(artist.monitored).toBe(false);
  });

  it.each([
    ["unreleased", "2099-01-01T00:00:00Z", { trackCount: 1, trackFileCount: 0 }],
    ["unknown release", undefined, { trackCount: 1, trackFileCount: 0 }],
    ["unknown files", "2020-01-01T00:00:00Z", undefined],
  ] as const)(
    "offers a direct album search when search again skips the album (%s)",
    async (_, releaseDate, statistics) => {
      lidarr.patchAlbum(heldAlbumId, { monitored: false, releaseDate, statistics });
      lidarr.fail({ method: "POST", route: "command", status: 400, body: {}, times: 1 });
      const result = await add("album", heldAlbum);
      expect(result.outcome).toBe("added");
      expect(codes(result)).toEqual(["partial_failure"]);
      const before = lidarr.requests.length;
      expect(await searchAgain(context, { kind: "album", id: heldAlbum })).toMatchObject({
        searched: 0,
        errors: [],
      });
      expect(writesSince(before)).toEqual([]);
      expect(result.errors[0]?.remediation).toContain("album search directly in the application");
    },
  );

  it("reports an album monitored whose search could not be started as a partial failure", async () => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    // The command route refusing once: an unobserved state.
    lidarr.fail({ method: "POST", route: "command", status: 400, body: {}, times: 1 });

    const result = await add("album", heldAlbum);

    expect(result.outcome).toBe("added");
    expect(codes(result)).toEqual(["partial_failure"]);
    expect(result.errors[0]?.remediation).toMatch(
      /media_search_again only if.*released.*confirmed missing.*artist.*monitored.*album search directly in the application/u,
    );
    expect(result.warnings).toContain(
      "it is now monitored, but the search for it could not be started",
    );
    expect(lidarr.albums().find((album) => album.id === heldAlbumId)?.monitored).toBe(true);
    // Monitored now, it is in the library, and a repeat sends nothing.
    const before = lidarr.requests.length;
    expect((await add("album", heldAlbum)).outcome).toBe("already_in_library");
    expect(writesSince(before)).toEqual([]);
  });

  it("publishes no secret an answer carries, in a title or an error", async () => {
    // An album candidate whose title, and an add whose refusal, name a
    // credential: unobserved states.
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Row[];
    lidarr.queueAlbumCandidates([
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum
          ? {
              ...record,
              title: `Example http://user:secret-token@lidarr.example.invalid ${lidarr.apiKey}`,
            }
          : record,
      ),
    ]);
    const found = await findTitles(context, { text: newAlbum, kind: "album" });
    lidarr.fail({
      method: "POST",
      route: "album",
      status: 503,
      body: { message: `LidarrAPI down at http://user:secret-token@lidarr.example.invalid` },
    });
    const failed = await add("album", newAlbum);

    expect(codes(failed)).toEqual(["metadata_unavailable"]);
    for (const published of [JSON.stringify(found), JSON.stringify(failed)]) {
      expect(published).not.toContain("secret-token");
      expect(published).not.toContain(lidarr.apiKey);
      expect(published).not.toContain("127.0.0.1");
    }
  });
});

describe("music adds of one artist, one at a time", () => {
  it("creates a new artist once when two adds of its albums overlap, and the refused one succeeds once it settles", async () => {
    await twoAlbumsOfOneNewArtist();
    lidarr.delayWrites(40);

    const results = await Promise.all([add("album", newAlbum), add("album", otherNewAlbum)]);

    expect(results.map((result) => result.outcome ?? codes(result)[0]).sort()).toEqual([
      "added",
      "conflict",
    ]);
    expect(sent("POST", "album")).toHaveLength(1);
    expect(artistsBy(newAlbumArtist)).toHaveLength(1);
    // The refused add read the artist only after the first had created it.
    const create = lidarr.requests.findIndex((request) => request.method === "POST");
    const reads = lidarr.requests
      .map((request, index) => ({ request, index }))
      .filter(({ request }) => request.route === "artist" && request.query.mbId === newAlbumArtist);
    expect(reads.at(-1)?.index).toBeGreaterThan(create);
    expect(state.titleLocks.size).toBe(0);

    lidarr.scan(Number(heldBy(newAlbumArtist).id));
    const refused = results[0]?.outcome === "added" ? otherNewAlbum : newAlbum;
    expect((await add("album", refused)).outcome).toBe("added");
    expect(artistsBy(newAlbumArtist)).toHaveLength(1);
  });

  it("sends one create when an artist add overlaps an add of one of its albums", async () => {
    lidarr.delayWrites(40);

    await Promise.all([add("artist", newAlbumArtist), add("album", newAlbum)]);

    expect([...sent("POST", "artist"), ...sent("POST", "album")]).toHaveLength(1);
    expect(artistsBy(newAlbumArtist)).toHaveLength(1);
  });

  it("runs an arr edit of an artist and an add of one of its albums one after the other", async () => {
    // An album candidate nesting the recorded artist 17: an unobserved state.
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Row[];
    const held = lidarr.artists().find((record) => record.id === heldArtistId);
    lidarr.queueAlbumCandidates([
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum ? { ...record, artist: { ...held } } : record,
      ),
    ]);
    const arr = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr), state });
    const query = findToolDefinition("arr_library_query") as ToolDefinition;
    const change = findToolDefinition("arr_library_change") as ToolDefinition;
    const listed = await query.handle(
      arr,
      query.inputSchema.parse({ view: "artists", applications: ["lidarr"] }),
    );
    const artist = (
      listed.applications[0]?.data as { items: { id: string; reference: string }[] }
    ).items.find((item) => item.id === String(heldArtistId));
    lidarr.delayWrites(40);

    const editing = change.handle(
      arr,
      change.inputSchema.parse({
        intent: "edit_media",
        mode: "apply",
        items: [artist?.reference],
        changes: { monitored: false },
      }),
    );
    for (
      let tries = 0;
      tries < 200 && sent("PUT", `artist/${heldArtistId}`).length === 0;
      tries += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const added = await add("album", newAlbum);
    expect((await editing).status).toBe("ok");

    // The add waited on the edit's claim and read the artist the edit left:
    // unmonitored, so it warns, and sends that record as it now reads.
    expect(codes(added)).toEqual([]);
    expect(added.outcome).toBe("added");
    expect(added.warnings).toEqual([
      "its artist is not monitored, so no search for it runs until the artist is, and it has to be searched for again then",
    ]);
    expect(lidarr.writes.map((write) => `${write.method} ${write.route}`)).toEqual([
      `PUT artist/${heldArtistId}`,
      "POST album",
    ]);
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({
      id: heldArtistId,
      monitored: false,
    });
    expect(state.titleLocks.size).toBe(0);
  });
});

describe("an album held unmonitored under another artist than the lookup names", () => {
  it("claims and guards the artist the library holds it under, refusing while that artist is pending", async () => {
    // Album 63 held unmonitored under artist 17, and a lookup of its id
    // nesting the recorded artist 18 instead: an unobserved state built from
    // recorded records.
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Row[];
    const other = lidarr.artists().find((record) => record.id === 18);
    const stored = lidarr.artists().find((record) => record.id === heldArtistId);
    const candidate = recorded.find((record) => record.foreignAlbumId === heldAlbum);
    lidarr.fail({
      method: "GET",
      route: "album/lookup",
      status: 200,
      body: [{ ...candidate, id: heldAlbumId, artistId: 18, artist: other }],
    });
    // The artist the album is filed under is still applying its own add.
    lidarr.rearm(heldArtistId);

    const refused = await add("album", heldAlbum);

    expect(codes(refused)).toEqual(["conflict"]);
    expect(writesSince(0)).toEqual([]);
    expect(sent("GET", `artist/${heldArtistId}`).length).toBeGreaterThan(0);
    expect(state.titleLocks.size).toBe(0);

    lidarr.settle(heldArtistId);
    const added = await add("album", heldAlbum);
    expect(codes(added)).toEqual([]);
    expect(added.outcome).toBe("added");
    expect(writesSince(0).map((write) => write.route)).toEqual(["album/monitor", "command"]);
    expect(stored?.addOptions).toBeUndefined();
  });
});

describe("a music find whose membership read fails", () => {
  it("reports the kind's own error rather than rejecting, whether the read fails or answers malformed", async () => {
    // The album route, which the membership read uses, failing once or
    // answering a record it cannot read: unobserved states.
    for (const failure of [
      { status: 503, body: {}, code: "unexpected_response" },
      { status: 200, body: [{ id: "not-an-id" }], code: "unexpected_response" },
    ]) {
      // A fresh instance each time, so no read still in flight from the
      // last search meets this failure.
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = mediaContext();
      lidarr.fail({
        method: "GET",
        route: "album",
        status: failure.status,
        body: failure.body,
        times: 1,
      });
      const result = await findTitles(context, { text: "Example", kind: "album" });

      expect(result.titles).toEqual([]);
      expect(result.errors.map((error) => error.code)).toEqual([failure.code]);
    }
  });
});

describe("what a music find and add rest on", () => {
  /** The recorded candidate of an album id, as an album lookup would answer it. */
  async function albumCandidate(id: string): Promise<Row> {
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Row[];
    const found = recorded.find((record) => record.foreignAlbumId === id);
    if (found === undefined) {
      throw new Error(`No recorded candidate ${id}`);
    }
    return found;
  }

  it("decides a monitored album under the artist it is filed under, after an arr write to that artist", async () => {
    // Album 63, filed under artist 17, offered by a lookup nesting artist 18:
    // an unobserved state built from recorded records.
    const other = lidarr.artists().find((record) => record.id === 18);
    lidarr.fail({
      method: "GET",
      route: "album/lookup",
      status: 200,
      body: [
        { ...(await albumCandidate(heldAlbum)), id: heldAlbumId, artistId: 18, artist: other },
      ],
    });
    const arr = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr), state });
    const query = findToolDefinition("arr_library_query") as ToolDefinition;
    const change = findToolDefinition("arr_library_change") as ToolDefinition;
    const artists = await query.handle(
      arr,
      query.inputSchema.parse({ view: "artists", applications: ["lidarr"] }),
    );
    const artist = (
      artists.applications[0]?.data as { items: { id: string; reference: string }[] }
    ).items.find((item) => item.id === String(heldArtistId));
    const albums = await query.handle(
      arr,
      query.inputSchema.parse({
        view: "albums",
        artist: artist?.reference,
        applications: ["lidarr"],
      }),
    );
    const album = (
      albums.applications[0]?.data as { items: { id: string; reference: string }[] }
    ).items.find((item) => item.id === String(heldAlbumId));
    lidarr.delayWrites(40);

    const unmonitoring = change.handle(
      arr,
      change.inputSchema.parse({
        intent: "set_monitoring",
        mode: "apply",
        items: [album?.reference],
        monitored: false,
      }),
    );
    for (let tries = 0; tries < 200 && sent("PUT", "album/monitor").length === 0; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const added = await add("album", heldAlbum);
    expect((await unmonitoring).status).toBe("ok");

    // The add waited on artist 17's claim, found the album the write left
    // unmonitored, and monitored it again rather than calling it held.
    expect(added.outcome).toBe("added");
    expect(
      lidarr.writes.map((write) => [
        write.route,
        (write.body as Row).monitored ?? (write.body as Row).name,
      ]),
    ).toEqual([
      ["album/monitor", false],
      ["album/monitor", true],
      ["command", "AlbumSearch"],
    ]);
  });

  it("publishes no candidate whose id is not one its kind admits", async () => {
    // An album candidate whose id is a credential URL: an unobserved state.
    lidarr.queueAlbumCandidates([
      [
        {
          ...(await albumCandidate(newAlbum)),
          foreignAlbumId: "http://user:secret-token@lidarr.example.invalid",
        },
      ],
    ]);
    const result = await findTitles(context, { text: "Example", kind: "album" });

    expect(result.titles).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("secret-token");
  });

  it("finds a held album the lookup leaves unmarked, and an unmarked held artist, in the library", async () => {
    // Lookups answering a held album and a held artist without the library's
    // id: unobserved states built from recorded records.
    const { id: _id, ...unmarked } = await albumCandidate(heldAlbum);
    lidarr.fail({ method: "GET", route: "album/lookup", status: 200, body: [unmarked] });
    const albums = await findTitles(context, { text: heldAlbum, kind: "album" });
    expect(albums.titles).toEqual([expect.objectContaining({ id: heldAlbum, in_library: true })]);

    const artist = lidarr.artists().find((record) => record.id === heldArtistId);
    const { id: _artistId, ...unmarkedArtist } = artist ?? {};
    lidarr.fail({ method: "GET", route: "artist/lookup", status: 200, body: [unmarkedArtist] });
    const artists = await findTitles(context, {
      text: String(artist?.foreignArtistId),
      kind: "artist",
    });
    expect(artists.titles).toEqual([
      expect.objectContaining({ id: artist?.foreignArtistId, in_library: true }),
    ]);
  });

  it("reads a held album under the id as the source spells it, and creates nothing the lookup says is held", async () => {
    // Album 63 stored under an upper-cased id, which a lookup of its id
    // answers in that spelling: an unobserved state.
    const lettered = "00000000-0000-4000-800a-00000000000a";
    lidarr.patchAlbum(heldAlbumId, { foreignAlbumId: lettered.toUpperCase() });
    lidarr.fail({
      method: "GET",
      route: "album/lookup",
      status: 200,
      body: [
        {
          ...(await albumCandidate(heldAlbum)),
          foreignAlbumId: lettered.toUpperCase(),
          id: heldAlbumId,
          artistId: heldArtistId,
          artist: lidarr.artists().find((record) => record.id === heldArtistId),
        },
      ],
      times: 2,
    });
    expect((await add("album", lettered)).outcome).toBe("already_in_library");
    expect(writesSince(0)).toEqual([]);

    // A lookup marking an album held that no read of the library finds.
    lidarr.fail({
      method: "GET",
      route: "album/lookup",
      status: 200,
      body: [{ ...(await albumCandidate(newAlbum)), id: 999_999 }],
      times: 2,
    });
    expect(codes(await add("album", newAlbum))).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);
  });

  it("refuses an album whose record does not say whether it is monitored, in an add and a find", async () => {
    // Album 63 answered with no monitored flag: an unobserved state.
    lidarr.patchAlbum(heldAlbumId, { monitored: null });

    expect(codes(await add("album", heldAlbum))).toEqual(["unexpected_response"]);
    const found = await findTitles(context, { text: heldAlbum, kind: "album" });
    expect(found.errors.map((error) => error.code)).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);
  });

  it.each([undefined, null, "", "   ", 17])(
    "does not monitor an album whose initial artist folder is unusable (%j)",
    async (path) => {
      lidarr.patchAlbum(heldAlbumId, { monitored: false });
      const artist = lidarr.artists().find((record) => record.id === heldArtistId);
      if (!artist) throw new Error("Expected the recorded artist");
      artist.path = path;
      const result = await add("album", heldAlbum);
      expect(codes(result)).toEqual(["unexpected_response"]);
      expect(result.warnings).toEqual([]);
      expect(writesSince(0)).toEqual([]);
      expect(lidarr.albums().find((record) => record.id === heldAlbumId)?.monitored).toBe(false);
    },
  );

  it.each([
    ["album", 401, "upstream_authentication", false, "credentials"],
    ["album retry", 429, "rate_limit", true, "Wait before retrying"],
    ["artist/17", 403, "upstream_authentication", false, "credentials"],
    ["artist/17", "timeout", "timeout", true, "Retry once"],
  ] as const)(
    "keeps the %s verification error after monitoring (%s)",
    async (read, status, code, recoverable, remediation) => {
      lidarr.patchAlbum(heldAlbumId, { monitored: false });
      lidarr.onRequest(({ method, route }) => {
        if (method !== "PUT" || route !== "album/monitor") return;
        if (status === "timeout") {
          const client = context.registry.adapter("lidarr")?.client;
          if (!client) throw new Error("Expected the album source");
          const get = client.get;
          client.get = async (path, query) => {
            if (path !== read) return get(path, query);
            throw new UpstreamError("timeout", { application: "lidarr", operation: path });
          };
          return;
        }
        if (read === "album retry") {
          lidarr.fail({ method: "GET", route: "album", status: 503, body: {}, times: 1 });
        }
        lidarr.fail({
          method: "GET",
          route: read === "album retry" ? "album" : read,
          status,
          body: { message: "private response" },
          times: 1,
        });
      });
      const result = await add("album", heldAlbum);
      expect(result.errors).toMatchObject([{ code, recoverable }]);
      expect(result.errors[0]?.remediation).toContain(remediation);
      expect(result.errors[0]?.remediation).toMatch(
        /Recheck the album.*media_search_again.*album search directly/u,
      );
      expect(result.warnings).toEqual([expect.stringMatching(/no search was started/u)]);
      expect(JSON.stringify(result)).not.toContain("private response");
      expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
    },
  );

  it("monitors an album only once a read confirms it, searching only then", async () => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    // The monitoring write answered but applied to nothing: an unobserved state.
    lidarr.monitorOnly([]);

    const unapplied = await add("album", heldAlbum);
    expect(codes(unapplied)).toEqual(["unexpected_response"]);
    expect(sent("POST", "command")).toEqual([]);
    lidarr.monitorOnly(undefined);

    // The write applied and its answer lost: confirmed by the read, and
    // searched for.
    lidarr.onRequest((request) => {
      if (request.method === "PUT" && request.route === "album/monitor") {
        lidarr.loseWriteAnswers(true);
      } else if (request.method === "POST") {
        lidarr.loseWriteAnswers(false);
      }
      return undefined;
    });
    const lost = await add("album", heldAlbum);
    expect(codes(lost)).toEqual([]);
    expect(lost.outcome).toBe("added");
    expect(sent("POST", "command")).toHaveLength(1);
  });

  it.each([
    { lost: false, search: true },
    { lost: true, search: true },
    { lost: false, search: false },
    { lost: true, search: false },
  ])(
    "reports the verified monitoring retry after HTTP 503 (lost answer: $lost, search: $search)",
    async ({ lost, search }) => {
      lidarr.patchAlbum(heldAlbumId, { monitored: false });
      // The monitoring change applies, but the first confirmation read fails.
      // The next read sees it, even when the write's own answer was lost.
      lidarr.onRequest(({ method, route }) => {
        if (method === "PUT" && route === "album/monitor") {
          lidarr.loseWriteAnswers(lost);
          lidarr.fail({ method: "GET", route: "album", status: 503, body: {}, times: 1 });
        } else if (method === "POST") {
          lidarr.loseWriteAnswers(false);
          if (!search)
            lidarr.fail({ method: "POST", route: "command", status: 500, body: {}, times: 1 });
        }
      });
      const result = await add("album", heldAlbum);
      expect(result.outcome).toBe("added");
      expect(codes(result)).toEqual(search ? [] : ["partial_failure"]);
      expect(result.warnings).toEqual(
        search
          ? []
          : [expect.stringMatching(/it is now monitored.*search.*could not be confirmed/u)],
      );
      if (!search)
        expect(result.errors[0]?.remediation).toMatch(
          /check.*search.*start.*media_search_again only if.*released.*confirmed missing.*artist.*monitored.*album search directly in the application/iu,
        );
      expect(sent("PUT", "album/monitor")).toHaveLength(1);
      expect(sent("POST", "command")).toHaveLength(1);

      const before = lidarr.requests.length;
      expect((await add("album", heldAlbum)).outcome).toBe("already_in_library");
      expect(writesSince(before)).toEqual([]);
    },
  );
});

/** Lidarr's profiles are plain lists, never pages, so no case here has a cut page. */
describe("a music add over profiles it cannot read whole", () => {
  const kinds = [
    ["artist", newArtist],
    ["album", newAlbum],
  ] as const;
  const standard = { id: 1, name: "Standard" };
  const reserved = { id: 2, name: "None" };

  /** What the created artist was sent with, whichever kind created it. */
  function sentArtist(kind: "artist" | "album"): Row {
    const body = bodyOf(sent("POST", kind)[0]);
    return kind === "artist" ? body : (body.artist as Row);
  }

  it.each(kinds)(
    "refuses an %s when the only readable quality profile is not the only one",
    async (kind, id) => {
      for (const row of [{ name: "Example" }, { id: null }, { id: "9" }, { id: 0 }, null]) {
        lidarr.replaceConfiguration("qualityprofile", [{ id: 1, name: "Any" }, row]);
        const unset = await add(kind, id, mediaContext({ ...defaults, [kind]: {} }));
        expect(codes(unset), JSON.stringify(row)).toEqual(["unexpected_response"]);
        const absent = { ...defaults, [kind]: { qualityProfile: "Example" } };
        expect(codes(await add(kind, id, mediaContext(absent))), JSON.stringify(row)).toEqual([
          "unexpected_response",
        ]);
      }
      expect(writesSince(0)).toEqual([]);

      // The configured one was read, so the row beside it decides nothing.
      expect((await add(kind, id)).outcome).toBe("added");
      expect(sentArtist(kind).qualityProfileId).toBe(1);
    },
  );

  it.each([
    ["artist", "one with no name", [{ id: 1 }]],
    ["artist", "one with a null name", [{ id: 1, name: null }]],
    ["artist", "one with a blank name", [{ id: 1, name: " " }]],
    ["artist", "one with no name beside the reserved one", [{ id: 1, name: null }, reserved]],
    ["artist", "one whose name is no text", [{ id: 1, name: 5 }, reserved]],
    // The one with no name may be the reserved one.
    ["artist", "a named one and one with no name", [standard, { id: 2 }]],
    [
      "artist",
      "a named one, the reserved one, and one with no name",
      [standard, reserved, { id: 3 }],
    ],
    ["artist", "one with no id", [{ name: "Standard" }, reserved]],
    ["artist", "one with a null id", [{ id: null, name: "Standard" }, reserved]],
    ["artist", "one with an id of zero", [{ id: 0, name: "Standard" }, reserved]],
    ["artist", "one with a negative id", [{ id: -1, name: "Standard" }, reserved]],
    ["artist", "a row that is no profile", [standard, reserved, null]],
    ["album", "a named one and one with no name", [standard, { id: 2 }]],
    ["album", "a named one and one with a null name", [standard, { id: 2, name: null }]],
    ["album", "the reserved one with an id of zero", [standard, { id: 0, name: "None" }]],
    ["album", "the reserved one with no id", [standard, { name: "None" }]],
    ["album", "a row that is no profile", [standard, reserved, null]],
  ] as const)("refuses an %s when its metadata profiles are %s", async (kind, _state, profiles) => {
    lidarr.replaceConfiguration("metadataprofile", profiles);
    const id = kind === "artist" ? newArtist : newAlbum;
    expect(codes(await add(kind, id))).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);
  });

  it.each(kinds)("refuses an %s when its metadata profiles cannot be read", async (kind, id) => {
    lidarr.fail({ method: "GET", route: "metadataprofile", status: 500, body: {}, times: 1 });
    expect(codes(await add(kind, id))).toEqual(["unexpected_response"]);
    lidarr.fail({ method: "GET", route: "qualityprofile", status: 500, body: {}, times: 1 });
    expect(codes(await add(kind, id))).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);
  });

  it.each(kinds)(
    "does not say an %s's configured metadata profile is gone while one has no name",
    async (kind, id) => {
      const on = (metadataProfile: string) =>
        mediaContext({ ...defaults, [kind]: { qualityProfile: "Any", metadataProfile } });
      lidarr.replaceConfiguration("metadataprofile", [standard, reserved, { id: 3 }]);
      expect(codes(await add(kind, id, on("Gone")))).toEqual(["unexpected_response"]);
      expect(writesSince(0)).toEqual([]);

      expect((await add(kind, id, on("Standard"))).outcome).toBe("added");
      expect(sentArtist(kind).metadataProfileId).toBe(1);
    },
  );

  it.each(kinds)(
    "does not say an %s's configured quality profile is gone while one has no name",
    async (kind, id) => {
      const gone = mediaContext({ ...defaults, [kind]: { qualityProfile: "Gone" } });
      for (const name of [undefined, null, " "]) {
        lidarr.replaceConfiguration("qualityprofile", [
          { id: 1, name: "Any" },
          { id: 2, name },
        ]);
        expect(codes(await add(kind, id, gone)), String(name)).toEqual(["unexpected_response"]);
      }
      lidarr.replaceConfiguration("qualityprofile", [{ id: 1, name: "Any" }]);
      expect(codes(await add(kind, id, gone))).toEqual(["deployment_configuration"]);
      expect(writesSince(0)).toEqual([]);
    },
  );

  it("keeps the answers that do not rest on the profile with no name", async () => {
    // Two named ones could be the artist's, whatever the third is called.
    const example = { id: 4, name: "Example" };
    lidarr.replaceConfiguration("metadataprofile", [standard, reserved, { id: 3 }, example]);
    expect(codes(await add("artist", newArtist))).toEqual(["deployment_configuration"]);
    expect(writesSince(0)).toEqual([]);
    // The reserved one was found, and an album's artist takes no other.
    expect((await add("album", newAlbum)).outcome).toBe("added");
    expect(sentArtist("album").metadataProfileId).toBe(2);
  });

  it("does not take a root folder with no path for the only one", async () => {
    for (const path of [undefined, null, " "]) {
      lidarr.replaceConfiguration("rootfolder", [{ id: 1, name: "Example", path }]);
      for (const [kind, id] of kinds) {
        expect(codes(await add(kind, id)), `${kind} ${path}`).toEqual(["unexpected_response"]);
      }
    }
    expect(writesSince(0)).toEqual([]);
  });
});

/**
 * The library is asked for the artist or album itself, so the id the lookup
 * reports is not what says it is absent, and an unreadable one refuses nothing.
 */
describe("a music add over the id its lookup reports", () => {
  it.each([
    ["artist", newArtist],
    ["album", newAlbum],
  ] as const)("asks the library whether it holds an %s", async (kind, id) => {
    const field = kind === "artist" ? "foreignArtistId" : "foreignAlbumId";
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", `${kind}/lookup`)))
      .body as Row[];
    const row = recorded.find((record) => record[field] === id);
    for (const unreadable of [null, -1]) {
      await lidarr.close();
      lidarr = await startLidarrInstance();
      state = createWorkflowState();
      context = mediaContext();
      lidarr.fail({
        method: "GET",
        route: `${kind}/lookup`,
        status: 200,
        body: [{ ...row, id: unreadable }],
      });

      lidarr.fail({ method: "GET", route: kind, status: 500, body: {}, times: 1 });
      expect(codes(await add(kind, id))).toEqual(["unexpected_response"]);
      expect(writesSince(0)).toEqual([]);

      expect((await add(kind, id)).outcome).toBe("added");
      expect((await add(kind, id)).outcome).toBe("already_in_library");
      expect(sent("POST", kind)).toHaveLength(1);
    }
  });
});

/** Every shape of an id that names no record; `undefined` is one left out. */
const unusableIds = [
  ["zero", 0],
  ["negative", -1],
  ["missing", undefined],
  ["null", null],
  ["text", "7"],
  ["fractional", 1.5],
] as const;

/** Lidarr gives every record it holds a positive id, so any other names no record. */
describe("a music add over a library record whose id is unusable", () => {
  it.each(unusableIds)(
    "monitors no album the library answers under a %s id",
    async (_, unusable) => {
      // Only the library's own answer: the lookup still marks the album held.
      lidarr.patchAlbum(heldAlbumId, { monitored: false });
      const album = lidarr.albums().find((record) => record.id === heldAlbumId);
      lidarr.answerRead("album", () => [{ ...album, id: unusable }]);
      expect(codes(await add("album", heldAlbum))).toEqual(["unexpected_response"]);
      expect(lidarr.requests.at(-1)?.route).toBe("album");
      expect(writesSince(0)).toEqual([]);
    },
  );

  it.each(unusableIds)("searches for no album read back under a %s id", async (_, unusable) => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    lidarr.onRequest(({ method }) => {
      if (method !== "PUT") return;
      const album = lidarr.albums().find((record) => record.id === heldAlbumId);
      lidarr.answerRead("album", () => [{ ...album, monitored: true, id: unusable }]);
    });
    const result = await add("album", heldAlbum);
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(result.warnings).toEqual([expect.stringMatching(/no search was started/u)]);
    expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
  });

  it.each(unusableIds)("does not settle a lost album create on a %s id", async (_, unusable) => {
    const lose = (id: unknown) =>
      lidarr.onRequest(({ method, body }) => {
        if (method !== "POST") return;
        lidarr.loseWriteAnswers(true);
        const { artist } = body as Row;
        lidarr.answerRead("album", () => [
          { ...(body as Row), id, artistId: heldArtistId, artist },
        ]);
      });
    lose(unusable);
    const result = await add("album", newAlbum);
    expect(result.outcome).toBeUndefined();
    expect(codes(result)).toEqual(["unavailable_application"]);
    expect(sent("POST", "album")).toHaveLength(1);

    // Under an id a record has, the same answer settles it.
    await lidarr.close();
    lidarr = await startLidarrInstance();
    state = createWorkflowState();
    context = mediaContext();
    lose(99);
    expect((await add("album", newAlbum)).outcome).toBe("added");
  });

  it.each(unusableIds)(
    "adds nothing where the library answers the artist under a %s id",
    async (_, id) => {
      await twoAlbumsOfOneNewArtist();
      expect((await add("album", newAlbum)).outcome).toBe("added");
      const artist = heldBy(newAlbumArtist);
      lidarr.settle(Number(artist.id));
      lidarr.answerRead("artist", () => [{ ...artist, id }]);
      const before = lidarr.requests.length;
      for (const [kind, title] of [
        ["album", otherNewAlbum],
        ["artist", newAlbumArtist],
      ] as const) {
        if (kind === "artist") {
          const { id: _id, ...unmarked } = artist;
          lidarr.fail({ method: "GET", route: "artist/lookup", status: 200, body: [unmarked] });
        }
        const result = await add(kind, title);
        expect(result.outcome, kind).toBeUndefined();
        expect(codes(result), kind).toEqual(["unexpected_response"]);
        expect(lidarr.requests.at(-1)?.route, kind).toBe("artist");
      }
      expect(writesSince(before)).toEqual([]);
    },
  );
});

/** Lidarr answers one album or none for a MusicBrainz id: an unobserved state. */
describe("a music add over several library records of one album", () => {
  const orders = [
    ["one of no id after it", 0, false],
    ["one of no id before it", 0, true],
    ["another record after it", 99, false],
    ["another record before it", 99, true],
  ] as const;

  /** Answers the album read with `row` and a copy of it under another id. */
  function answerBoth(row: Row, otherId: number, otherFirst: boolean): void {
    const other = { ...row, id: otherId };
    lidarr.answerRead("album", () => (otherFirst ? [other, row] : [row, other]));
  }

  it.each(orders)("monitors neither, with %s", async (_, otherId, otherFirst) => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    const album = lidarr.albums().find((record) => record.id === heldAlbumId);
    const artist = lidarr.artists().find((record) => record.id === heldArtistId);
    answerBoth({ ...album, artist }, otherId, otherFirst);
    const result = await add("album", heldAlbum);
    expect(result.outcome).toBeUndefined();
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);
  });

  it.each(orders)("starts no search once monitored, with %s", async (_, otherId, otherFirst) => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    lidarr.onRequest(({ method }) => {
      if (method !== "PUT") return;
      const album = lidarr.albums().find((record) => record.id === heldAlbumId);
      const artist = lidarr.artists().find((record) => record.id === heldArtistId);
      answerBoth({ ...album, artist, monitored: true }, otherId, otherFirst);
    });
    const result = await add("album", heldAlbum);
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(result.warnings).toEqual([expect.stringMatching(/no search was started/u)]);
    expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
  });

  it.each(orders)("does not settle a lost create, with %s", async (_, otherId, otherFirst) => {
    lidarr.onRequest(({ method, body }) => {
      if (method !== "POST") return;
      lidarr.loseWriteAnswers(true);
      answerBoth({ ...(body as Row), id: 98, artistId: heldArtistId }, otherId, otherFirst);
    });
    const result = await add("album", newAlbum);
    expect(result.outcome).toBeUndefined();
    expect(codes(result)).toEqual(["unavailable_application"]);
    expect(sent("POST", "album")).toHaveLength(1);
  });
});

describe("a lost music create the library does not confirm", () => {
  it.each([
    ["artist", newArtist, "artist/lookup", "fails"],
    ["artist", newArtist, "artist/lookup", "leaves it out"],
    ["album", newAlbum, "album", "fails"],
    ["album", newAlbum, "album", "leaves it out"],
  ] as const)(
    "stays unknown for an %s (%s) where the %s reread %s",
    async (kind, id, route, how) => {
      let rereadFrom = Number.POSITIVE_INFINITY;
      lidarr.onRequest(({ method }) => {
        if (method !== "POST") return;
        rereadFrom = lidarr.requests.length;
        lidarr.loseWriteAnswers(true);
        const [status, body] = how === "fails" ? [500, {}] : [200, []];
        lidarr.fail({ method: "GET", route, status, body });
      });
      const result = await add(kind, id);
      expect(result.outcome).toBeUndefined();
      expect(codes(result)).toEqual(["unavailable_application"]);
      expect(sent("POST", kind)).toHaveLength(1);
      expect(writesSince(0)).toHaveLength(1);
      expect(lidarr.requests.slice(rereadFrom).map((request) => request.route)).toContain(route);
    },
  );
});
