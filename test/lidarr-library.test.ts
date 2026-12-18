import { beforeAll, describe, expect, it } from "vitest";
import type { LibraryQueryRequest } from "../src/adapters/library/requests.js";
import { type LibraryQueryOutcome, runLibraryQuery } from "../src/adapters/library/service.js";
import {
  calendarEvents,
  fixtureBody,
  jsonResponse,
  libraryHarness,
  lookupResults,
  mediaFiles,
  mediaItems,
  paging,
  type UpstreamCall,
  wantedItems,
} from "./support/library.js";

/**
 * The Lidarr library views, over the bodies a Lidarr 3.1.6.5079 instance
 * returned.
 *
 * Lidarr's child routes answer an unfiltered request with the whole library or
 * refuse it, so what these tests hold above all is the request each view
 * sends: every read below the artist names what bounds it, and no request for
 * a whole child collection is ever sent.
 */

const routes = [
  "artist",
  "artist/lookup",
  "album",
  "album/lookup",
  "track",
  "trackfile",
  "wanted/missing",
  "wanted/cutoff",
  "calendar",
] as const;

const fixtures = new Map<string, unknown>();

beforeAll(async () => {
  for (const route of routes) {
    fixtures.set(route, await fixtureBody("lidarr", route));
  }
});

function body<TBody = unknown>(route: (typeof routes)[number]): TBody {
  const value = fixtures.get(route);
  if (value === undefined) {
    throw new Error(`Missing loaded fixture for lidarr ${route}`);
  }
  return value as TBody;
}

type UpstreamRecord = Record<string, unknown>;

interface Run {
  readonly outcome: LibraryQueryOutcome;
  readonly calls: readonly UpstreamCall[];
}

/** Answers every request from the fixture recorded for its route. */
function servingRecorded(call: UpstreamCall): Response {
  const route = call.url.pathname.replace(/^\/api\/v1\//u, "") as (typeof routes)[number];
  return jsonResponse(body(route));
}

async function run(
  request: LibraryQueryRequest,
  respond: (call: UpstreamCall) => Response | Promise<Response> = servingRecorded,
): Promise<Run> {
  const harness = libraryHarness("lidarr", respond);
  const outcome = await runLibraryQuery("lidarr", harness.client, request);
  return { outcome, calls: harness.calls };
}

function expectOk(outcome: LibraryQueryOutcome) {
  if (outcome.status !== "ok") {
    throw new Error(`Expected an ok outcome, got ${outcome.error.code}: ${outcome.error.message}`);
  }
  return outcome;
}

/** Each request as its route and its parameters, repeated ones kept in order. */
function requested(calls: readonly UpstreamCall[]): readonly [string, readonly string[]][] {
  return calls.map((call) => [
    call.url.pathname,
    [...call.url.searchParams].map(([name, value]) => `${name}=${value}`),
  ]);
}

describe("lidarr artists", () => {
  it("reads the unpaged artist collection once and windows it here", async () => {
    const artists = body<UpstreamRecord[]>("artist");
    const first = await run({ view: "artists", detail: "summary", paging: paging(10) });
    const ok = expectOk(first.outcome);

    expect(requested(first.calls)).toEqual([["/api/v1/artist", []]]);
    expect(mediaItems(ok.data).map((item) => item.ref.id)).toEqual(
      artists.slice(0, 10).map((artist) => String(artist.id)),
    );
    expect(ok.continuation).toMatchObject({ pageSize: 10, returned: 10, hasMore: true });

    const next = await run({
      view: "artists",
      detail: "summary",
      paging: paging(10, ok.continuation.cursor),
    });
    expect(requested(next.calls)).toEqual([["/api/v1/artist", []]]);
    expect(mediaItems(expectOk(next.outcome).data).map((item) => item.ref.id)).toEqual(
      artists.slice(10, 20).map((artist) => String(artist.id)),
    );
  });

  it("names each artist by its library id and publishes its MusicBrainz id as text", async () => {
    const ok = expectOk(
      (await run({ view: "artists", detail: "full", ids: [17], paging: paging() })).outcome,
    );
    const [artist] = mediaItems(ok.data);
    const recorded = body<UpstreamRecord[]>("artist").find((entry) => entry.id === 17);

    expect(artist?.ref).toEqual({ application: "lidarr", kind: "artist", id: "17" });
    expect(artist?.title).toBe(recorded?.artistName);
    expect(artist?.monitoring).toEqual({ monitored: true });
    expect(artist?.statistics).toEqual({ fileCount: 13, sizeOnDiskBytes: 953_152_053 });
    expect(artist?.qualityProfile).toEqual({
      application: "lidarr",
      kind: "quality_profile",
      id: "1",
    });
    expect(artist?.rootFolder?.kind).toBe("root_folder");
    expect(artist?.detail?.path).toBe(recorded?.path);
    if (artist?.application !== "lidarr" || artist.lidarr.kind !== "artist") {
      throw new Error("Expected a Lidarr artist");
    }
    expect(artist.lidarr).toEqual({
      kind: "artist",
      musicBrainzId: recorded?.foreignArtistId,
      artistType: recorded?.artistType,
      disambiguation: recorded?.disambiguation,
      ended: false,
      monitorNewItems: "all",
      metadataProfile: { application: "lidarr", kind: "metadata_profile", id: "1" },
      albumCount: 4,
    });
    expect(typeof artist.lidarr.musicBrainzId).toBe("string");
  });

  it("filters by monitored state on the collection it read", async () => {
    const ok = expectOk(
      (await run({ view: "artists", detail: "summary", monitored: false, paging: paging() }))
        .outcome,
    );
    expect(mediaItems(ok.data)).toEqual([]);
  });
});

describe("lidarr albums", () => {
  it("reads only the artist's albums, each with its selected release", async () => {
    const { outcome, calls } = await run({
      view: "albums",
      detail: "summary",
      artistId: 17,
      paging: paging(),
    });
    const ok = expectOk(outcome);

    expect(requested(calls)).toEqual([["/api/v1/album", ["artistId=17"]]]);
    const albums = mediaItems(ok.data);
    expect(albums.map((album) => album.ref.id)).toEqual(["63", "64", "65", "66"]);
    const album = albums.find((entry) => entry.ref.id === "64");
    if (album?.application !== "lidarr" || album.lidarr.kind !== "album") {
      throw new Error("Expected a Lidarr album");
    }
    expect(album.ref).toEqual({ application: "lidarr", kind: "album", id: "64" });
    expect(album.year).toBe(2239);
    expect(album.statistics).toEqual({ fileCount: 7, sizeOnDiskBytes: 667_507_017 });
    expect(album.lidarr).toEqual({
      kind: "album",
      artistId: 17,
      musicBrainzId: "00000000-0000-4000-8000-000000000005",
      albumType: "Album",
      secondaryTypes: undefined,
      releaseDate: "2239-03-31T00:00:00Z",
      selectedRelease: {
        musicBrainzId: "00000000-0000-4000-8000-000000000006",
        trackCount: 7,
        mediumCount: 1,
      },
      trackCount: 7,
    });
  });

  it("reads the named albums by id rather than the whole collection", async () => {
    const recorded = body<UpstreamRecord[]>("album");
    const { outcome, calls } = await run(
      { view: "albums", detail: "summary", artistId: 17, albumIds: [64, 63], paging: paging() },
      // The same captured body, narrowed as the instance narrows it.
      (call) => {
        const wanted = call.url.searchParams.getAll("albumIds");
        return jsonResponse(recorded.filter((album) => wanted.includes(String(album.id))));
      },
    );

    expect(requested(calls)).toEqual([["/api/v1/album", ["albumIds=64", "albumIds=63"]]]);
    expect(mediaItems(expectOk(outcome).data).map((album) => album.ref.id)).toEqual(["63", "64"]);
  });

  it("does not report another artist's album as this one's", async () => {
    const { outcome } = await run({
      view: "albums",
      detail: "summary",
      artistId: 3,
      albumIds: [64],
      paging: paging(),
    });
    expect(mediaItems(expectOk(outcome).data)).toEqual([]);
  });
});

describe("lidarr tracks and track files", () => {
  it("reads one album's tracks by the album that bounds them", async () => {
    const { outcome, calls } = await run({
      view: "tracks",
      detail: "summary",
      albumId: 64,
      paging: paging(),
    });

    expect(requested(calls)).toEqual([["/api/v1/track", ["albumId=64"]]]);
    const tracks = mediaItems(expectOk(outcome).data);
    expect(tracks).toHaveLength(7);
    const [first] = tracks;
    if (first?.application !== "lidarr" || first.lidarr.kind !== "track") {
      throw new Error("Expected a Lidarr track");
    }
    expect(first.ref).toEqual({ application: "lidarr", kind: "track", id: "1782" });
    // A track is monitored through its album, so it reports no state of its own.
    expect(first.monitoring).toBeUndefined();
    expect(first.lidarr).toEqual({
      kind: "track",
      artistId: 17,
      albumId: 64,
      mediumNumber: 1,
      trackNumber: "0",
      absoluteTrackNumber: 1,
      durationMs: 0,
      hasFile: true,
      trackFileId: 404,
    });
  });

  it("reads an artist's track files by the artist", async () => {
    const { outcome, calls } = await run({
      view: "track_files",
      detail: "full",
      artistId: 17,
      paging: paging(),
    });

    expect(requested(calls)).toEqual([["/api/v1/trackfile", ["artistId=17"]]]);
    const files = mediaFiles(expectOk(outcome).data);
    expect(
      new Set(files.map((file) => (file.application === "lidarr" ? file.lidarr.albumId : 0))),
    ).toEqual(new Set([63, 64]));
    const [file] = files;
    expect(file?.ref).toEqual({ application: "lidarr", kind: "track_file", id: "404" });
    expect(file?.parent).toEqual({ application: "lidarr", kind: "artist", id: "17" });
    expect(file?.quality).toBe("FLAC");
    expect(file?.sizeBytes).toBe(69_207_475);
    expect(file?.detail?.mediaInfo?.audioCodec).toBe("FLAC");
  });

  it("reads one album's files by the album, and only the artist's", async () => {
    const recorded = body<UpstreamRecord[]>("trackfile");
    const narrowed = (call: UpstreamCall) =>
      jsonResponse(
        recorded.filter((file) => String(file.albumId) === call.url.searchParams.get("albumId")),
      );
    const album = await run(
      { view: "track_files", detail: "summary", artistId: 17, albumId: 63, paging: paging() },
      narrowed,
    );

    expect(requested(album.calls)).toEqual([["/api/v1/trackfile", ["albumId=63"]]]);
    expect(mediaFiles(expectOk(album.outcome).data).map((file) => file.ref.id)).toEqual([
      "603",
      "604",
      "605",
      "606",
      "607",
      "608",
    ]);

    const elsewhere = await run(
      { view: "track_files", detail: "summary", artistId: 3, albumId: 63, paging: paging() },
      narrowed,
    );
    expect(mediaFiles(expectOk(elsewhere.outcome).data)).toEqual([]);
  });
});

describe("lidarr wanted albums", () => {
  it("asks the instance for one page of missing albums", async () => {
    const { outcome, calls } = await run({
      view: "missing_albums",
      detail: "summary",
      paging: paging(10),
    });

    expect(requested(calls)).toEqual([
      ["/api/v1/wanted/missing", ["includeArtist=true", "page=1", "pageSize=10"]],
    ]);
    const ok = expectOk(outcome);
    const wanted = wantedItems(ok.data);
    expect(wanted).toHaveLength(10);
    expect(wanted[0]?.media.ref).toEqual({ application: "lidarr", kind: "album", id: "105" });
    expect(wanted[0]?.wanted).toEqual({ reason: "missing", expectedAt: "2246-01-08T00:00:00Z" });
    expect(ok.continuation.hasMore).toBe(true);
  });

  it("passes a monitored filter through and reads the cutoff list the same way", async () => {
    const { outcome, calls } = await run({
      view: "cutoff_unmet_albums",
      detail: "summary",
      monitored: false,
      paging: paging(),
    });

    expect(requested(calls)).toEqual([
      ["/api/v1/wanted/cutoff", ["includeArtist=true", "monitored=false", "page=1", "pageSize=25"]],
    ]);
    const ok = expectOk(outcome);
    expect(wantedItems(ok.data)).toEqual([]);
    expect(ok.continuation.hasMore).toBe(false);
  });
});

describe("lidarr calendar", () => {
  it("dates each album by its release date, inside the bounded window it asked for", async () => {
    const { outcome, calls } = await run({
      view: "calendar",
      detail: "summary",
      start: "2026-07-01",
      end: "2027-06-30",
      paging: paging(),
    });

    expect(requested(calls)).toEqual([
      [
        "/api/v1/calendar",
        ["end=2027-06-30", "includeArtist=true", "start=2026-07-01", "unmonitored=true"],
      ],
    ]);
    const events = calendarEvents(expectOk(outcome).data);
    expect(
      events.map((event) => [event.media.ref.kind, event.media.ref.id, event.start, event.hasFile]),
    ).toEqual([
      ["album", "23", "2247-05-12T00:00:00Z", true],
      ["album", "47", "2247-11-10T00:00:00Z", false],
    ]);
    expect(events[0]?.radarr).toBeUndefined();
  });
});

describe("lidarr lookup", () => {
  it("answers a name from both lookups, each result saying which record it is a candidate for", async () => {
    const { outcome, calls } = await run({
      view: "lookup",
      detail: "summary",
      term: "example",
      paging: paging(100),
    });

    expect([...requested(calls)].sort()).toEqual([
      ["/api/v1/album/lookup", ["term=example"]],
      ["/api/v1/artist/lookup", ["term=example"]],
    ]);
    const results = lookupResults(expectOk(outcome).data);
    expect(results).toHaveLength(
      body<unknown[]>("artist/lookup").length + body<unknown[]>("album/lookup").length,
    );
    const [artist] = results;
    const album = results.find(
      (result) => result.application === "lidarr" && result.lidarr.kind === "album",
    );
    expect(artist?.ref).toEqual({
      application: "lidarr",
      kind: "artist_lookup",
      id: "00000000-0000-4000-8000-000000000001",
    });
    expect(artist?.application === "lidarr" ? artist.lidarr.kind : undefined).toBe("artist");
    expect(album?.ref?.kind).toBe("album_lookup");
    expect(album?.application === "lidarr" ? album.lidarr : undefined).toMatchObject({
      kind: "album",
      musicBrainzId: "00000000-0000-4000-8000-000000000001",
      albumType: "Album",
    });
    // The recorded term matched one artist and one album the library holds,
    // each linked to its library record by library id while the candidate is
    // still named by its MusicBrainz id; every other candidate is new.
    expect(
      results.flatMap((result) =>
        result.existing === undefined ? [] : [[result.ref?.kind, result.existing]],
      ),
    ).toEqual([
      ["artist_lookup", { application: "lidarr", kind: "artist", id: "5" }],
      ["album_lookup", { application: "lidarr", kind: "album", id: "19" }],
    ]);
  });

  it("asks both lookups for one MusicBrainz id by its lidarr: term", async () => {
    const term = "lidarr:00000000-0000-4000-8000-000000000001";
    const { outcome, calls } = await run({
      view: "lookup",
      detail: "summary",
      term,
      paging: paging(),
    });

    expect([...requested(calls)].sort()).toEqual([
      ["/api/v1/album/lookup", [`term=${term}`]],
      ["/api/v1/artist/lookup", [`term=${term}`]],
    ]);
    expect(expectOk(outcome).status).toBe("ok");
  });
});

describe("lidarr lookup while its metadata service is failing", () => {
  const term = "lidarr:00000000-0000-4000-8000-000000000001";
  const metadataFailure = () =>
    jsonResponse(
      {
        message: "Search for 'example' failed. Unable to communicate with LidarrAPI.",
        description: "SkyHookException: example trace",
      },
      503,
    );

  /** Answers one lookup from its captured body, narrowed to the id, and fails the other. */
  const failing = (failed: "artist" | "album", found: readonly unknown[]) => (call: UpstreamCall) =>
    call.url.pathname.endsWith(`/${failed}/lookup`) ? metadataFailure() : jsonResponse(found);

  it("keeps an artist found by its id when the album lookup fails, and says so", async () => {
    const [artist] = body<UpstreamRecord[]>("artist/lookup");
    const { outcome } = await run(
      { view: "lookup", detail: "summary", term, paging: paging() },
      failing("album", [artist]),
    );
    const ok = expectOk(outcome);
    expect(lookupResults(ok.data).map((result) => result.ref?.kind)).toEqual(["artist_lookup"]);
    expect(ok.warnings).toEqual([
      "lidarr: the request to album/lookup failed because the instance's metadata service is unavailable (status 503); only the other lookup's match is reported",
    ]);
    expect(JSON.stringify(ok)).not.toContain("SkyHook");
  });

  it("keeps an album found by its id when the artist lookup fails, and says so", async () => {
    const [album] = body<UpstreamRecord[]>("album/lookup");
    const { outcome } = await run(
      { view: "lookup", detail: "summary", term, paging: paging() },
      failing("artist", [album]),
    );
    const ok = expectOk(outcome);
    expect(lookupResults(ok.data).map((result) => result.ref?.kind)).toEqual(["album_lookup"]);
    expect(ok.warnings).toHaveLength(1);
    expect(ok.warnings[0]).toContain("artist/lookup");
  });

  it("reports the failure when the id was found by neither lookup", async () => {
    const { outcome } = await run(
      { view: "lookup", detail: "summary", term, paging: paging() },
      failing("album", []),
    );
    expect(outcome.status === "error" ? outcome.error.code : "ok").toBe("metadata_unavailable");
  });

  it("reports the failure for a name, whatever the other lookup found", async () => {
    const [artist] = body<UpstreamRecord[]>("artist/lookup");
    const { outcome } = await run(
      { view: "lookup", detail: "summary", term: "example", paging: paging() },
      failing("album", [artist]),
    );
    expect(outcome.status === "error" ? outcome.error.code : "ok").toBe("metadata_unavailable");
  });
});

describe("lidarr views no other application serves", () => {
  it("refuses a music view on Sonarr and a television view on Lidarr before sending anything", async () => {
    const lidarr = await run({ view: "series", detail: "summary", paging: paging() });
    expect(lidarr.outcome.status === "error" ? lidarr.outcome.error.code : "ok").toBe(
      "unsupported_capability",
    );
    expect(lidarr.calls).toEqual([]);

    const harness = libraryHarness("sonarr", () => jsonResponse([]));
    const sonarr = await runLibraryQuery("sonarr", harness.client, {
      view: "albums",
      detail: "summary",
      artistId: 17,
      paging: paging(),
    });
    expect(sonarr.status === "error" ? sonarr.error.code : "ok").toBe("unsupported_capability");
    expect(harness.calls).toEqual([]);
  });
});
