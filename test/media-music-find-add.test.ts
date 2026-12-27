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
import { readStatus } from "../src/tools/media/status.js";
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

const operatorSearch =
  "Ask this server's operator to check the album and start a search for it in the application if it needs one.";

const partialAdd = { code: "partial_failure", message: "some of the request did not complete" };

const notStartedWarning = "it is now monitored, but the search for it could not be started";

const unmonitoredArtist =
  "its artist is not monitored, so no search for it runs until the artist is";

const unknownMonitoring = {
  recoverable: false,
  remediation:
    "The album may still become monitored, and no search was started. Ask this server's operator to check the album.",
};

const checkStatus =
  "check media_status: if the album is not in the library, add it again; if it counts as missing, use media_search_again; if it does not count as missing although files are missing, ask this server's operator to check why.";

const unusableAnswer = {
  code: "unexpected_response",
  message: "the source of albums answered in a way this server cannot use",
};

const conflicting = {
  code: "conflict",
  message: "the source of albums reported a conflicting change",
};

const limited = {
  code: "rate_limit",
  message: "the source of albums is limiting requests",
};

const albumChanged = {
  recoverable: true,
  remediation: `The album or its artist changed, and no search was started, so ${checkStatus}`,
};

const searchLater = {
  recoverable: true,
  remediation: `No search was started. Wait, then ${checkStatus}`,
};

const artistSetup = {
  recoverable: true,
  remediation: `No search was started. Wait until the application has finished setting up the artist, then ${checkStatus}`,
};

const unconfirmedSearch = {
  recoverable: false,
  remediation:
    "The search may have started, so do not search again. Ask this server's operator to " +
    "check what became of it.",
};

/** An add over a source of this name whose create got no answer and was not found afterwards. */
const unansweredAdd = (source: "artists" | "albums") => ({
  code: "unavailable_application",
  message: `the source of ${source} could not be reached`,
  recoverable: false,
  remediation:
    "What this add did is unknown. Do not repeat it: ask this server's operator to check what it did.",
});

const noSearchWarning = "Monitoring may have changed, but no search was started.";

/** An album's status over an empty queue, which the double has no answer for by itself. */
function statusOf(id: string) {
  lidarr.answerRead("queue/details", () => []);
  return readStatus(context, { kind: "album", id });
}

/** An unmonitored album that was released and has no files, whose artist may be unmonitored. */
function missingAlbum(artistMonitored = true): void {
  lidarr.patchAlbum(heldAlbumId, {
    monitored: false,
    releaseDate: "2020-01-01T00:00:00Z",
    statistics: { trackCount: 1, trackFileCount: 0 },
  });
  const artist = lidarr.artists().find((record) => record.id === heldArtistId);
  if (artist === undefined) throw new Error("Expected the recorded artist");
  artist.monitored = artistMonitored;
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
      expect(refused.errors, status).toEqual([
        {
          code: "conflict",
          message: "the source of albums reported a conflicting change",
          recoverable: true,
          remediation:
            "An earlier change may not have finished. Retry later; if it persists, ask this server's operator to check it.",
        },
      ]);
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
    "sends an album media_search_again would skip to the operator (%s)",
    async (_, releaseDate, statistics) => {
      lidarr.patchAlbum(heldAlbumId, { monitored: false, releaseDate, statistics });
      lidarr.fail({ method: "POST", route: "command", status: 429, body: {}, times: 1 });
      const result = await add("album", heldAlbum);
      expect(result.outcome).toBe("added");
      expect(result.errors).toEqual([
        { ...partialAdd, recoverable: false, remediation: operatorSearch },
      ]);
      const before = lidarr.requests.length;
      expect(await searchAgain(context, { kind: "album", id: heldAlbum })).toMatchObject({
        searched: 0,
        errors: [],
      });
      expect(writesSince(before)).toEqual([]);
    },
  );

  it.each([
    [429, ""],
    [
      400,
      "Sending the same request again will not help. Ask this server's operator to check why the source of albums refused it. ",
    ],
  ])(
    "sends the refused search of an unmonitored artist's album to the operator (HTTP %i)",
    async (status, first) => {
      missingAlbum(false);
      lidarr.fail({ method: "POST", route: "command", status, body: {}, times: 1 });

      const result = await add("album", heldAlbum);

      expect(result.outcome).toBe("added");
      expect(result.errors).toEqual([
        { ...partialAdd, recoverable: false, remediation: `${first}${operatorSearch}` },
      ]);
      expect(result.warnings).toEqual([unmonitoredArtist, notStartedWarning]);
      expect(sent("POST", "command")).toHaveLength(1);
      expect((await searchAgain(context, { kind: "album", id: heldAlbum })).searched).toBe(0);
    },
  );

  it.each([
    [true, 500],
    [false, 500],
    [true, 503],
  ])(
    "advises no other search after one that may have started (artist monitored: %s, HTTP %i)",
    async (artistMonitored, status) => {
      missingAlbum(artistMonitored);
      const body = { message: "LidarrAPI down" };
      lidarr.fail({ method: "POST", route: "command", status, body, times: 1 });

      const result = await add("album", heldAlbum);

      expect(result.outcome).toBe("added");
      expect(result.warnings).toEqual([
        ...(artistMonitored ? [] : [unmonitoredArtist]),
        "it is now monitored, but the search for it could not be confirmed",
      ]);
      expect(result.errors).toEqual([{ ...partialAdd, ...unconfirmedSearch }]);
      expect(sent("POST", "command")).toHaveLength(1);
    },
  );

  it("advises no other search after one that was queued and only its answer was lost", async () => {
    missingAlbum();
    lidarr.onRequest(({ route }) => {
      if (route === "command") lidarr.loseWriteAnswers(true);
    });

    const result = await add("album", heldAlbum);

    expect(result.outcome).toBe("added");
    expect(result.errors).toEqual([{ ...partialAdd, ...unconfirmedSearch }]);
    expect(result.warnings).toEqual([
      "it is now monitored, but the search for it could not be confirmed",
    ]);
    expect(lidarr.writes.filter(({ route }) => route === "command")).toMatchObject([
      { method: "POST", body: { name: "AlbumSearch", albumIds: [heldAlbumId] } },
    ]);
  });

  // An undefined value leaves the field out of that read.
  it.each([
    [true, false],
    [false, true],
    [true, undefined],
    [undefined, true],
  ])(
    "sends a limited search to the operator where its reads disagree on the artist (monitored with the album: %s, by itself: %s)",
    async (first, last) => {
      missingAlbum();
      const artist = lidarr.artists().find((record) => record.id === heldArtistId);
      if (artist === undefined) throw new Error("Expected the recorded artist");
      lidarr.onRequest(({ method }) => {
        if (method !== "PUT") return;
        // The album is read with its artist first, then the artist by itself.
        artist.monitored = first;
        lidarr.onRequest(({ route }) => {
          if (route === `artist/${heldArtistId}`) artist.monitored = last;
        });
      });
      lidarr.fail({ method: "POST", route: "command", status: 429, body: {}, times: 1 });

      const result = await add("album", heldAlbum);

      expect(result.outcome).toBe("added");
      expect(result.errors).toEqual([
        { ...partialAdd, recoverable: false, remediation: operatorSearch },
      ]);
      expect(result.warnings).toEqual([
        ...(last === false ? [unmonitoredArtist] : []),
        notStartedWarning,
      ]);
      expect(lidarr.requests.slice(-3).map(({ route }) => route)).toEqual([
        "album",
        `artist/${heldArtistId}`,
        "command",
      ]);
    },
  );

  it("advises a search again once a rate limit no longer refuses it", async () => {
    missingAlbum();
    lidarr.fail({ method: "POST", route: "command", status: 429, body: {}, times: 1 });

    const result = await add("album", heldAlbum);

    expect(result.outcome).toBe("added");
    expect(result.warnings).toEqual([notStartedWarning]);
    expect(result.errors).toEqual([
      {
        ...partialAdd,
        recoverable: true,
        remediation:
          "Wait for the rate limit to clear, then use media_search_again to start the search.",
      },
    ]);
    expect(await searchAgain(context, { kind: "album", id: heldAlbum })).toMatchObject({
      searched: 1,
      errors: [],
    });
    expect(sent("POST", "command")).toHaveLength(2);
  });

  it.each([
    [401, "Ask this server's operator to correct the credentials for the source of albums."],
    [
      400,
      "Sending the same request again will not help. Ask this server's operator to check why the source of albums refused it.",
    ],
  ])("sends a search HTTP %i refused to the operator", async (status, first) => {
    missingAlbum();
    lidarr.fail({ method: "POST", route: "command", status, body: {}, times: 1 });

    expect((await add("album", heldAlbum)).errors).toEqual([
      { ...partialAdd, recoverable: false, remediation: `${first} ${operatorSearch}` },
    ]);
  });

  it("reports an album monitored whose search could not be started as a partial failure", async () => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    // The command route refusing once: an unobserved state.
    lidarr.fail({ method: "POST", route: "command", status: 400, body: {}, times: 1 });

    const result = await add("album", heldAlbum);

    expect(result.outcome).toBe("added");
    expect(codes(result)).toEqual(["partial_failure"]);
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
    ["album", 401, "upstream_authentication", "refused this server's credentials"],
    ["album retry", 429, "rate_limit", "is limiting requests"],
    ["artist/17", 403, "upstream_authentication", "refused this server's credentials"],
    ["artist/17", "timeout", "timeout", "did not answer in time"],
  ] as const)(
    "keeps the %s verification error after monitoring (%s)",
    async (read, status, code, problem) => {
      const recoverable = code !== "upstream_authentication";
      let timedOut = false;
      missingAlbum();
      lidarr.onRequest(({ method, route }) => {
        if (method !== "PUT" || route !== "album/monitor") return;
        if (status === "timeout") {
          const client = context.registry.adapter("lidarr")?.client;
          if (!client) throw new Error("Expected the album source");
          const get = client.get;
          client.get = async (path, query) => {
            if (path !== read) return get(path, query);
            client.get = get;
            timedOut = true;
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
      const first = recoverable
        ? "No search was started. Wait, then"
        : "Ask this server's operator to correct the credentials for the source of albums. Then";
      expect(result.errors).toEqual([
        {
          code,
          message: `the source of albums ${problem}`,
          recoverable,
          remediation: `${first} ${checkStatus}`,
        },
      ]);
      expect(result.warnings).toEqual([noSearchWarning]);
      expect(timedOut).toBe(status === "timeout");
      expect(JSON.stringify(result)).not.toContain("private response");
      expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);

      // The failure is over, and the album is monitored and still missing.
      expect(await statusOf(heldAlbum)).toMatchObject({ in_library: true, missing: 1 });
      expect(await searchAgain(context, { kind: "album", id: heldAlbum })).toMatchObject({
        searched: 1,
        errors: [],
      });
    },
  );

  it.each([true, false])(
    "waits for the artist's setup before the album is searched for (left monitored: %s)",
    async (monitored) => {
      missingAlbum();
      lidarr.onRequest(({ method }) => {
        if (method === "PUT") lidarr.rearm(heldArtistId);
      });
      const result = await add("album", heldAlbum);
      lidarr.onRequest(undefined);
      expect(result.errors).toEqual([{ ...conflicting, ...artistSetup }]);
      expect(sent("POST", "command")).toEqual([]);

      lidarr.settle(heldArtistId);
      lidarr.patchAlbum(heldAlbumId, { monitored });
      const status = await statusOf(heldAlbum);
      if (monitored) {
        expect(status).toMatchObject({ in_library: true, missing: 1 });
        expect((await searchAgain(context, { kind: "album", id: heldAlbum })).searched).toBe(1);
      } else {
        expect(status.in_library).toBe(false);
        expect((await add("album", heldAlbum)).outcome).toBe("added");
      }
      expect(sent("POST", "command")).toHaveLength(1);
    },
  );

  it("sends a monitored album without files that does not count as missing to the operator", async () => {
    missingAlbum(false);
    lidarr.onRequest(({ method }) => {
      if (method === "PUT")
        lidarr.fail({ method: "GET", route: "artist/17", status: 429, body: {}, times: 1 });
    });
    expect((await add("album", heldAlbum)).errors).toEqual([{ ...limited, ...searchLater }]);

    // The limit is over, and the album's artist is still not monitored.
    expect(await statusOf(heldAlbum)).toMatchObject({ in_library: true, have: 0, missing: 0 });
    expect((await searchAgain(context, { kind: "album", id: heldAlbum })).searched).toBe(0);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("sends an album still read as unmonitored to the operator, whatever fails next", async () => {
    missingAlbum();
    lidarr.monitorOnly([]);
    lidarr.onRequest(({ method }) => {
      if (method === "PUT")
        lidarr.fail({ method: "GET", route: "artist/17", status: 429, body: {}, times: 1 });
    });
    expect((await add("album", heldAlbum)).errors).toEqual([{ ...limited, ...unknownMonitoring }]);
    expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
  });

  it.each(["album", "artist"])(
    "checks an album whose %s was gone after it was monitored",
    async (gone) => {
      missingAlbum();
      lidarr.onRequest(({ method }) => {
        if (method !== "PUT") return;
        lidarr.onRequest(({ route }) => {
          lidarr.onRequest(undefined);
          if (gone === "album" && route === "album")
            lidarr.patchAlbum(heldAlbumId, { foreignAlbumId: newAlbum });
          else lidarr.fail({ method: "GET", route: "artist/17", status: 404, body: {} });
        });
      });
      const result = await add("album", heldAlbum);
      expect(result.errors).toEqual([
        { ...(gone === "album" ? conflicting : unusableAnswer), ...albumChanged },
      ]);
      expect(sent("POST", "command")).toEqual([]);

      const status = await statusOf(heldAlbum);
      if (gone === "album") {
        expect(status.in_library).toBe(false);
        expect((await add("album", heldAlbum)).outcome).toBe("added");
      } else {
        expect(status).toMatchObject({ in_library: true, missing: 1 });
        expect((await searchAgain(context, { kind: "album", id: heldAlbum })).searched).toBe(1);
      }
    },
  );

  it.each([
    ["the artist check is limited", { ...limited, ...searchLater }],
    ["the artist is setting up", { ...conflicting, ...artistSetup }],
    ["the folder changed", { ...conflicting, ...albumChanged }],
  ])(
    "takes a monitoring change whose answer was lost as made once the album reads so (%s)",
    async (then, error) => {
      missingAlbum();
      const artist = lidarr.artists().find((record) => record.id === heldArtistId);
      if (artist === undefined) throw new Error("Expected the recorded artist");
      lidarr.onRequest(({ method }) => {
        if (method !== "PUT") return;
        lidarr.onRequest(undefined);
        lidarr.loseWriteAnswers(true);
        if (then === "the artist is setting up") lidarr.rearm(heldArtistId);
        else if (then === "the folder changed") artist.path = "/music/elsewhere";
        else lidarr.fail({ method: "GET", route: "artist/17", status: 429, body: {}, times: 1 });
      });
      expect((await add("album", heldAlbum)).errors).toEqual([error]);
      expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);

      lidarr.loseWriteAnswers(false);
      lidarr.settle(heldArtistId);
      expect(await statusOf(heldAlbum)).toMatchObject({ in_library: true, missing: 1 });
      expect((await searchAgain(context, { kind: "album", id: heldAlbum })).searched).toBe(1);
    },
  );

  it.each(["unreadable", "unmonitored", "gone", "answered by the metadata service"])(
    "sends a monitoring change whose answer was lost to the operator (album then %s)",
    async (then) => {
      missingAlbum();
      if (then === "unmonitored") lidarr.monitorOnly([]);
      lidarr.onRequest(({ method }) => {
        if (method !== "PUT") return;
        if (then === "answered by the metadata service") {
          const body = { message: "LidarrAPI down" };
          lidarr.fail({ method: "PUT", route: "album/monitor", status: 503, body, times: 1 });
          return;
        }
        lidarr.loseWriteAnswers(true);
        if (then === "gone") lidarr.answerRead("album", () => []);
        if (then === "unreadable")
          lidarr.fail({ method: "GET", route: "album", status: 429, body: {} });
      });
      const result = await add("album", heldAlbum);
      const failure = {
        unreadable: limited,
        unmonitored: {
          code: "unavailable_application",
          message: "the source of albums could not be reached",
        },
        gone: conflicting,
      }[then] ?? {
        code: "metadata_unavailable",
        message: "the metadata source of albums is failing",
      };
      expect(result.errors).toEqual([{ ...failure, ...unknownMonitoring }]);
      expect(result.outcome).toBeUndefined();
      expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
    },
  );

  it("sends a lost monitoring answer to the operator when the metadata service fails both reads after it", async () => {
    missingAlbum();
    lidarr.onRequest(({ method }) => {
      if (method !== "PUT") return;
      lidarr.loseWriteAnswers(true);
      const body = { message: "LidarrAPI down" };
      lidarr.fail({ method: "GET", route: "album", status: 503, body, times: 2 });
    });

    const result = await add("album", heldAlbum);

    expect(result.outcome).toBeUndefined();
    expect(result.errors).toEqual([
      {
        code: "metadata_unavailable",
        message: "the metadata source of albums is failing",
        ...unknownMonitoring,
      },
    ]);
    expect(result.warnings).toEqual([noSearchWarning]);
    // Both injected answers went to the read after the write and its retry.
    expect(lidarr.requests.slice(-3).map(({ method, route }) => [method, route])).toEqual([
      ["PUT", "album/monitor"],
      ["GET", "album"],
      ["GET", "album"],
    ]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("monitors an album only once a read confirms it, searching only then", async () => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    // The monitoring write answered but applied to nothing: an unobserved state.
    lidarr.monitorOnly([]);

    const unapplied = await add("album", heldAlbum);
    expect(unapplied.errors).toEqual([{ ...unusableAnswer, ...unknownMonitoring }]);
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
      if (!search) expect(result.errors).toEqual([{ ...partialAdd, ...unconfirmedSearch }]);
      expect(sent("PUT", "album/monitor")).toHaveLength(1);
      expect(sent("POST", "command")).toHaveLength(1);

      const before = lidarr.requests.length;
      expect((await add("album", heldAlbum)).outcome).toBe("already_in_library");
      expect(writesSince(before)).toEqual([]);
    },
  );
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

/** Ids of two rows of one record, where Lidarr answers an identifier with one or none. */
const severalRows = [
  [undefined, undefined],
  [undefined, 77],
  [77, undefined],
  [77, 77],
  [77, 78],
] as const;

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
      for (const row of [
        { name: "Example" },
        { id: null },
        { id: "9" },
        { id: 0 },
        { id: -1 },
        { id: 1.5 },
        null,
      ]) {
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

  it.each(kinds)(
    "refuses an %s when the metadata profile it takes may be one with no name",
    async (kind, id) => {
      for (const name of [undefined, null, " ", 5]) {
        const lists = {
          // An album's artist takes the reserved one, and an artist any other.
          artist: [
            [{ id: 1, name }],
            [{ id: 1, name }, reserved],
            [standard, { id: 2, name }],
            [standard, reserved, { id: 3, name }],
          ],
          album: [[{ id: 2, name }], [standard, { id: 2, name }]],
        };
        for (const profiles of lists[kind]) {
          lidarr.replaceConfiguration("metadataprofile", profiles);
          expect(codes(await add(kind, id)), JSON.stringify(profiles)).toEqual([
            "unexpected_response",
          ]);
        }
      }
      expect(writesSince(0)).toEqual([]);
    },
  );

  it.each(kinds)(
    "refuses an %s when the metadata profile it takes has no usable id",
    async (kind, id) => {
      for (const [state, unusable] of unusableIds) {
        lidarr.replaceConfiguration(
          "metadataprofile",
          kind === "artist"
            ? [{ ...standard, id: unusable }, reserved]
            : [standard, { ...reserved, id: unusable }],
        );
        expect(codes(await add(kind, id)), state).toEqual(["unexpected_response"]);
      }
      expect(writesSince(0)).toEqual([]);
    },
  );

  it.each(
    kinds.flatMap(([kind, id]) =>
      ["rootfolder", "qualityprofile", "metadataprofile"].map(
        (route) => [kind, route, id] as const,
      ),
    ),
  )("refuses an %s when its %s list cannot be read", async (kind, route, id) => {
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", route)))
      .body as Row[];
    for (const [status, body] of [
      [500, {}],
      [200, { records: recorded }],
      [200, null],
      // Beside a row that is nothing at all, no default is the only one.
      [200, [recorded[0], null]],
    ] as const) {
      lidarr.fail({ method: "GET", route, status, body, times: 1 });
      const unset = mediaContext({ ...defaults, [kind]: {} });
      expect(codes(await add(kind, id, unset)), JSON.stringify(body)).toEqual([
        "unexpected_response",
      ]);
    }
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
      for (const name of [undefined, null, " ", 5]) {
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

  it.each(kinds)("does not take a root folder it cannot read for an %s's", async (kind, id) => {
    const path = "/media/example/music";
    for (const folder of [
      ...[undefined, null, " ", 5].map((unusable) => ({ id: 1, path: unusable })),
      ...[undefined, null, "1", 1.5].map((unusable) => ({ id: unusable, path })),
    ]) {
      lidarr.replaceConfiguration("rootfolder", [{ name: "Example", ...folder }]);
      expect(codes(await add(kind, id)), JSON.stringify(folder)).toEqual(["unexpected_response"]);
    }
    // A configured path is not called absent while a folder reports none.
    lidarr.replaceConfiguration("rootfolder", [{ id: 1, name: "Example" }]);
    const configured = { ...defaults, [kind]: { qualityProfile: "Any", rootFolder: path } };
    expect(codes(await add(kind, id, mediaContext(configured)))).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);

    // The path is all an add sends of its folder.
    lidarr.replaceConfiguration("rootfolder", [{ id: 0, path }]);
    expect((await add(kind, id)).outcome).toBe("added");
    expect(sentArtist(kind).rootFolderPath).toBe(path);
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
    // One that is no number, or a lookup that fails, leaves no candidate to add.
    for (const [status, unreadable] of [
      [200, "7"],
      [200, 1.5],
      [500, undefined],
    ] as const) {
      const body = [{ ...row, id: unreadable }];
      lidarr.fail({ method: "GET", route: `${kind}/lookup`, status, body, times: 1 });
      expect(codes(await add(kind, id)), String(unreadable)).toEqual(["unexpected_response"]);
    }
    for (const ids of severalRows) {
      const body = ids.map((held) => ({ ...row, id: held }));
      lidarr.fail({ method: "GET", route: `${kind}/lookup`, status: 200, body, times: 1 });
      expect(codes(await add(kind, id)), JSON.stringify(ids)).toEqual(["unexpected_response"]);
    }
    expect(writesSince(0)).toEqual([]);

    for (const unreadable of [undefined, null, 0, -1]) {
      const label = String(unreadable);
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
      expect(codes(await add(kind, id)), label).toEqual(["unexpected_response"]);
      expect(writesSince(0), label).toEqual([]);

      expect((await add(kind, id)).outcome, label).toBe("added");
      expect(bodyOf(sent("POST", kind)[0]).id, label).toBe(0);
      expect((await add(kind, id)).outcome, label).toBe("already_in_library");
      expect(sent("POST", kind), label).toHaveLength(1);
    }
  });

  it("refuses an album whose rows name different artists", async () => {
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Row[];
    const row = recorded.find((record) => record.foreignAlbumId === newAlbum);
    const artist = { ...(row?.artist as Row), foreignArtistId: newArtist };
    const body = [row, { ...row, artist }];
    lidarr.fail({ method: "GET", route: "album/lookup", status: 200, body });
    expect(codes(await add("album", newAlbum))).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);
  });
});

/** Lidarr gives every record it holds a positive id, so any other names no record. */
describe("a music add over a library record whose id is unusable", () => {
  it.each(unusableIds)(
    "adds nothing where the library answers the artist under a %s id",
    async (_, id) => {
      await twoAlbumsOfOneNewArtist();
      expect((await add("album", newAlbum)).outcome).toBe("added");
      const artist = heldBy(newAlbumArtist);
      lidarr.settle(Number(artist.id));
      const { id: _id, ...unmarked } = artist;
      lidarr.fail({ method: "GET", route: "artist/lookup", status: 200, body: [unmarked] });
      const before = lidarr.requests.length;
      const refuseBoth = async (label: string) => {
        for (const [kind, title] of [
          ["album", otherNewAlbum],
          ["artist", newAlbumArtist],
        ] as const) {
          const result = await add(kind, title);
          expect(result.outcome, `${kind} ${label}`).toBeUndefined();
          expect(codes(result), `${kind} ${label}`).toEqual(["unexpected_response"]);
          expect(lidarr.requests.at(-1)?.route, `${kind} ${label}`).toBe("artist");
        }
      };
      // Beside it, answers that are no artist at all, or more than one.
      for (const body of [[{ ...artist, id }], null, {}, [null], [artist, artist]]) {
        lidarr.answerRead("artist", () => body);
        await refuseBoth(JSON.stringify(body));
      }
      lidarr.fail({ method: "GET", route: "artist", status: 500, body: {} });
      await refuseBoth("failed");
      expect(writesSince(before)).toEqual([]);
    },
  );

  // The artist's own record, which decides where its album is monitored and searched for.
  it.each([
    ...unusableIds.map(([state, id]) => [`a ${state} id`, 200, { id }] as const),
    ...[undefined, null, " ", 17].map(
      (id) => [`a MusicBrainz id of ${JSON.stringify(id)}`, 200, { foreignArtistId: id }] as const,
    ),
    ["a failed read", 500, {}],
  ] as const)("searches for no album whose artist answers with %s", async (_, status, fields) => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    const artist = lidarr.artists().find((record) => record.id === heldArtistId);
    const failure = {
      method: "GET",
      route: `artist/${heldArtistId}`,
      status,
      body: { ...artist, ...fields },
      times: 1,
    };
    lidarr.fail(failure);
    expect(codes(await add("album", heldAlbum))).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);

    lidarr.onRequest(({ method }) => {
      if (method === "PUT") lidarr.fail(failure);
    });
    const result = await add("album", heldAlbum);
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(result.warnings).toEqual([expect.stringMatching(/no search was started/u)]);
    expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
  });
});

/**
 * Lidarr answers one whole album or none for a MusicBrainz id, never a page, so
 * every answer here is an unobserved state that says nothing of the album.
 */
describe("a music add over an album the library's answer does not settle", () => {
  const without = (row: Row, field: string): Row => ({ ...row, [field]: undefined });
  const answers: readonly (readonly [string, (row: Row) => unknown])[] = [
    ...unusableIds.map(([state, id]) => [`a ${state} id`, (row: Row) => [{ ...row, id }]] as const),
    ["no MusicBrainz id", (row) => [without(row, "foreignAlbumId")]],
    ["a null MusicBrainz id", (row) => [{ ...row, foreignAlbumId: null }]],
    ["a blank MusicBrainz id", (row) => [{ ...row, foreignAlbumId: " " }]],
    ["a MusicBrainz id that is no text", (row) => [{ ...row, foreignAlbumId: 5 }]],
    ["no artist id", (row) => [without(row, "artistId")]],
    ["a null artist id", (row) => [{ ...row, artistId: null }]],
    ["an artist id of zero", (row) => [{ ...row, artistId: 0 }]],
    ["no monitored flag", (row) => [without(row, "monitored")]],
    ["a null monitored flag", (row) => [{ ...row, monitored: null }]],
    ["a monitored flag that is text", (row) => [{ ...row, monitored: "true" }]],
    ["a row that is nothing", () => [null]],
    ["nothing at all", () => null],
    ["no list", (row) => ({ records: [row] })],
    // Two rows, in either order: a copy under another id, or one record that
    // is monitored and not, or that has two MusicBrainz ids.
    ...(
      [
        ["a copy of no id", { id: 0 }, {}],
        ["another record", { id: 99 }, {}],
        ["itself unmonitored", { monitored: false }, { monitored: true }],
        ["itself under another MusicBrainz id", { foreignAlbumId: otherNewAlbum }, {}],
      ] as const
    ).flatMap(([label, other, fields]) => [
      [
        `${label} after it`,
        (row: Row) => [
          { ...row, ...fields },
          { ...row, ...other },
        ],
      ] as const,
      [
        `${label} before it`,
        (row: Row) => [
          { ...row, ...other },
          { ...row, ...fields },
        ],
      ] as const,
    ]),
  ];

  /** The recorded album 63 as the library answers it, with its artist nested. */
  function held(): Row {
    return {
      ...lidarr.albums().find((record) => record.id === heldAlbumId),
      artist: lidarr.artists().find((record) => record.id === heldArtistId),
    };
  }

  it.each(answers)("monitors nothing on %s", async (_, answer) => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    const row = held();
    lidarr.answerRead("album", () => answer(row));
    const result = await add("album", heldAlbum);
    expect(result.outcome).toBeUndefined();
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(lidarr.requests.at(-1)?.route).toBe("album");
    expect(writesSince(0)).toEqual([]);
  });

  it.each(answers)("creates nothing on %s", async (_, answer) => {
    // The lookup calls this one new, so only the library's answer can stop it.
    lidarr.answerRead("album", () => answer({ ...held(), id: 98, foreignAlbumId: newAlbum }));
    const result = await add("album", newAlbum);
    expect(result.outcome).toBeUndefined();
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);
  });

  it.each(answers)("starts no search once monitored, on %s", async (_, answer) => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    lidarr.onRequest(({ method }) => {
      if (method !== "PUT") return;
      const row = { ...held(), monitored: true };
      lidarr.answerRead("album", () => answer(row));
    });
    const result = await add("album", heldAlbum);
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(result.warnings).toEqual([expect.stringMatching(/no search was started/u)]);
    expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
  });

  // The artist an album is filed under decides whose claim its monitoring and search need.
  it.each([
    ["no artist", null] as const,
    ...[undefined, null, " ", 5].map(
      (id) => [`an artist id of ${JSON.stringify(id)}`, { foreignArtistId: id }] as const,
    ),
  ])("neither monitors nor searches for an album that nests %s", async (_, artist) => {
    lidarr.patchAlbum(heldAlbumId, { monitored: false });
    const nested = artist === null ? null : { ...(held().artist as Row), ...artist };
    let staged = true;
    lidarr.answerRead("album", () => [staged ? { ...held(), artist: nested } : held()]);
    expect(codes(await add("album", heldAlbum))).toEqual(["unexpected_response"]);
    expect(writesSince(0)).toEqual([]);

    staged = false;
    lidarr.onRequest(({ method }) => {
      if (method === "PUT") staged = true;
    });
    const result = await add("album", heldAlbum);
    expect(codes(result)).toEqual(["unexpected_response"]);
    expect(result.warnings).toEqual([expect.stringMatching(/no search was started/u)]);
    expect(writesSince(0).map(({ route }) => route)).toEqual(["album/monitor"]);
  });

  /** Loses the answer of the next create, after which the library answers so. */
  function loseCreate(answer: (row: Row) => unknown): void {
    lidarr.onRequest(({ method, body }) => {
      if (method !== "POST") return;
      lidarr.loseWriteAnswers(true);
      const row = { ...(body as Row), id: 98, artistId: heldArtistId };
      lidarr.answerRead("album", () => answer(row));
    });
  }

  it.each(answers)("does not settle a lost create on %s", async (_, answer) => {
    loseCreate(answer);
    const result = await add("album", newAlbum);
    expect(result.outcome).toBeUndefined();
    expect(result.errors).toEqual([unansweredAdd("albums")]);
    expect(sent("POST", "album")).toHaveLength(1);
    expect(lidarr.requests.at(-1)?.route).toBe("album");
  });

  it("settles a lost create on the one album the library answers", async () => {
    loseCreate((row) => [row]);
    expect((await add("album", newAlbum)).outcome).toBe("added");
    expect(sent("POST", "album")).toHaveLength(1);
  });

  it("refuses an album answered under both spellings it is asked for", async () => {
    const lettered = "00000000-0000-4000-800a-00000000000a";
    const upper = lettered.toUpperCase();
    const row = { ...held(), foreignAlbumId: upper };
    lidarr.fail({ method: "GET", route: "album/lookup", status: 200, body: [row] });
    lidarr.answerRead("album", (query) => [
      { ...row, monitored: query.get("foreignAlbumId") === upper },
    ]);
    expect(codes(await add("album", lettered))).toEqual(["unexpected_response"]);
    expect(sent("GET", "album").map(({ query }) => query.foreignAlbumId)).toEqual([
      lettered,
      upper,
    ]);
    expect(writesSince(0)).toEqual([]);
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
      expect(result.errors).toEqual([unansweredAdd(kind === "artist" ? "artists" : "albums")]);
      expect(sent("POST", kind)).toHaveLength(1);
      expect(writesSince(0)).toHaveLength(1);
      expect(lidarr.requests.slice(rereadFrom).map((request) => request.route)).toContain(route);
    },
  );

  it.each([
    ...unusableIds.map(([state, id]) => [`a ${state} id`, [id]] as const),
    ...severalRows.map((ids) => [`ids ${ids.map(String).join(" and ")}`, ids] as const),
  ])("stays unknown for an artist reread under %s", async (_, ids) => {
    lidarr.onRequest(({ method, body }) => {
      if (method !== "POST") return;
      lidarr.loseWriteAnswers(true);
      const answer = ids.map((id) => ({ ...(body as Row), id }));
      lidarr.fail({ method: "GET", route: "artist/lookup", status: 200, body: answer });
    });
    const result = await add("artist", newArtist);
    expect(result.outcome).toBeUndefined();
    expect(result.errors).toEqual([unansweredAdd("artists")]);
    expect(writesSince(0).map(({ route }) => route)).toEqual(["artist"]);
    expect(lidarr.requests.at(-1)?.route).toBe("artist/lookup");
  });
});

describe("a failing metadata service", () => {
  const later = {
    code: "metadata_unavailable",
    message: "the metadata source of albums is failing",
    recoverable: true,
    remediation:
      "Retry later. media_status can still check a title by its id if it is already in the library.",
  };
  const outage = () =>
    lidarr.fail({
      method: "GET",
      route: "album/lookup",
      status: 503,
      body: { message: "LidarrAPI down" },
      times: 1,
    });
  const find = (text: string) => findTitles(context, { kind: "album", text });
  const termsSince = (from: number) =>
    lidarr.requests
      .slice(from)
      .filter(({ route }) => route === "album/lookup")
      .map(({ query }) => query.term);
  /** Makes a call during an outage: its errors, once its only lookup is shown to be of `term`. */
  const failedLookup = async (term: string, call: () => Promise<Pick<AddResult, "errors">>) => {
    const before = lidarr.requests.length;
    const { errors } = await call();
    expect(termsSince(before)).toEqual([term]);
    return errors;
  };
  /** Repeats a search: the lookup terms it sent, and what it found. */
  const findAgain = async (text: string) => {
    const before = lidarr.requests.length;
    const { errors, titles } = await find(text);
    return {
      terms: termsSince(before),
      errors,
      titles: titles.map(({ id, in_library }) => [id, in_library]),
    };
  };

  it.each(["Example Album", `Example: ${heldAlbum}`])(
    "offers the id after a search by name, which still finds a title the library holds (%s)",
    async (name) => {
      // The application answers an id it holds without its metadata service.
      lidarr.onRequest(({ route, query }) => {
        if (route === "album/lookup" && query.term !== `lidarr:${heldAlbum}`) outage();
      });
      expect(await failedLookup(name, () => find(name))).toEqual([
        {
          ...later,
          remediation:
            "Retry later. If the title is already in the library, media_find with the MusicBrainz id as text can still find it.",
        },
      ]);
      expect(await findAgain(heldAlbum)).toEqual({
        terms: [`lidarr:${heldAlbum}`],
        errors: [],
        titles: [[heldAlbum, true]],
      });
      lidarr.onRequest(undefined);
      const found = await findAgain(name);
      expect(found).toMatchObject({ terms: [name], errors: [] });
      expect(found.titles).toContainEqual([heldAlbum, true]);
      expect(found.titles).toContainEqual([newAlbum, false]);
    },
  );

  it("offers a status by id while the lookup of an id fails", async () => {
    lidarr.answerRead("queue/details", () => []);
    lidarr.onRequest(({ route }) => {
      if (route === "album/lookup") outage();
    });
    expect(await failedLookup(`lidarr:${heldAlbum}`, () => find(heldAlbum))).toEqual([later]);
    const before = lidarr.requests.length;
    expect(await readStatus(context, { kind: "album", id: heldAlbum })).toMatchObject({
      id: heldAlbum,
      title: "Example Title 35 – Example Title 1",
      in_library: true,
      errors: [],
    });
    const reads = lidarr.requests.slice(before).map(({ route }) => route);
    expect(reads).toContain("album");
    expect(reads).not.toContain("album/lookup");
  });

  it("does not offer a search by id where the id was looked up", async () => {
    const term = `lidarr:${newAlbum}`;
    for (const text of [newAlbum, term]) {
      outage();
      expect(await failedLookup(term, () => find(text)), text).toEqual([later]);
      expect(await findAgain(text), text).toEqual({
        terms: [term],
        errors: [],
        titles: [[newAlbum, false]],
      });
    }
    // The double takes the upper-case prefix for a name, so it lists other albums too.
    const upperCase = `LIDARR:${newAlbum}`;
    outage();
    expect(await failedLookup(upperCase, () => find(upperCase))).toEqual([later]);
    const found = await findAgain(upperCase);
    expect(found).toMatchObject({ terms: [upperCase], errors: [] });
    expect(found.titles).toContainEqual([newAlbum, false]);
    outage();
    expect(await failedLookup(term, () => add("album", newAlbum))).toEqual([later]);
    expect(await add("album", newAlbum)).toMatchObject({
      outcome: "added",
      id: newAlbum,
      title: "Example Title 4 – Example Title 3",
    });
  });
});

describe("a music create answered 409", () => {
  const refused = {
    artist: {
      code: "conflict",
      message: "the source of artists reported a conflict, and this call added nothing",
      recoverable: true,
      remediation:
        "Find the title again to check whether it is already in the library, then retry if it is not.",
    },
    album: {
      code: "conflict",
      message:
        "the source of albums reported a conflict; this call did not add the album, but it may have added its artist or removed an import-list exclusion",
      recoverable: true,
      remediation:
        "Find the album and its artist again, and retry only if the album is not in the library. If the retry is refused as well, ask this server's operator to refresh the artist.",
    },
  } as const;
  const cases = [
    ["artist", newArtist, "artist/lookup"],
    ["album", newAlbum, "album"],
  ] as const;

  /** Refuses the create, running `act` before the library is read again. */
  function refuse(
    kind: "artist" | "album",
    act: (body: unknown) => void = () => {},
    status = 409,
  ): void {
    lidarr.fail({
      method: "POST",
      route: kind,
      status,
      body: { message: "constraint failed at http://user:secret-token@lidarr.example.invalid" },
    });
    lidarr.onRequest(({ method, body }) => {
      if (method === "POST") act(body);
    });
  }

  it.each(cases)("is a conflict where the %s is not in the library", async (kind, id) => {
    refuse(kind);
    const result = await add(kind, id);
    expect(result.outcome).toBeUndefined();
    expect(result.errors).toEqual([refused[kind]]);
    expect(writesSince(0)).toHaveLength(1);
  });

  it.each(cases)(
    "stays that conflict where the %s cannot be read again",
    async (kind, id, route) => {
      refuse(kind, () => lidarr.fail({ method: "GET", route, status: 500, body: {} }));
      expect((await add(kind, id)).errors).toEqual([refused[kind]]);
    },
  );

  it.each([
    [
      "is already_in_library after a 409 the library explains",
      409,
      "holds it",
      "already_in_library",
      [],
    ],
    [
      "stays a conflict the library cannot be asked about",
      409,
      "cannot be read",
      undefined,
      ["conflict"],
    ],
    ["stays a refusal after a 400", 400, "holds it", undefined, ["upstream_rejection"]],
  ] as const)(
    "%s where the lookup answers another id for the artist",
    async (_, status, library, outcome, errors) => {
      // A merged artist: the lookup answers the current id alone, while the
      // library still finds the artist by the id asked for. An unobserved state.
      const current = "00000000-0000-4000-8000-000000000999";
      refuse(
        "artist",
        (body) => {
          const merged = { ...(body as Row), id: 41, foreignArtistId: current };
          lidarr.fail({ method: "GET", route: "artist/lookup", status: 200, body: [merged] });
          lidarr.fail({
            method: "GET",
            route: "artist",
            status: library === "holds it" ? 200 : 500,
            body: [merged],
            neverServed: status === 400,
          });
        },
        status,
      );
      const result = await add("artist", newArtist);
      expect(result.outcome).toBe(outcome);
      expect(codes(result)).toEqual(errors);
      expect(result).toMatchObject(
        outcome === undefined ? {} : { id: newArtist, title: expect.any(String), warnings: [] },
      );
      expect(writesSince(0)).toHaveLength(1);
      if (status === 409) {
        expect(lidarr.requests.at(-1)).toMatchObject({
          route: "artist",
          query: { mbId: newArtist },
        });
      }
    },
  );

  const effects = "this call may have added the album's artist or removed an import-list exclusion";

  it.each([
    [409, ...cases[0], []],
    [409, ...cases[1], [effects]],
    [400, ...cases[1], []],
  ] as const)(
    "is already_in_library after a %i where the %s is found afterwards",
    async (status, kind, id, route, warnings) => {
      // The library's answer once something else has added the record.
      refuse(
        kind,
        (body) =>
          lidarr.fail({
            method: "GET",
            route,
            status: 200,
            body: [
              kind === "artist"
                ? { ...(body as Row), id: 41 }
                : { ...(body as Row), id: 41, artistId: heldArtistId, artist: heldArtistRow() },
            ],
          }),
        status,
      );
      const result = await add(kind, id);
      expect(result).toMatchObject({ outcome: "already_in_library", errors: [] });
      expect(result.warnings).toEqual(warnings);
      expect(writesSince(0)).toHaveLength(1);
    },
  );

  function heldArtistRow(): Row | undefined {
    return lidarr.artists().find((artist) => artist.id === heldArtistId);
  }
});
