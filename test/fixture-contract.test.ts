import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createSanitizer } from "../scripts/capture-sanitizer.mjs";
import { legacyStandIns } from "../scripts/legacy-stand-ins.mjs";
import {
  approvedFixtureInventory,
  approvedFixtures,
  approvedFixtureTuples,
  capturedBy,
  captureTargetFor,
  createFixtureInventory,
  type FixtureTuple,
  type FixtureVersion,
  fixtureApplications,
  fixturePathFor,
  keptFileExtensions,
  listedVocabularies,
  loadFixture,
  minimumFixtureTuples,
  providerVocabularies,
  type RecordedApplication,
  sensitiveScreensOf,
  shippedLanguages,
  structuralApplicationsOf,
  validateFixture,
  validateSanitizedValue,
} from "./support/fixtures.js";

const fixtureRoot = fileURLToPath(new URL("./fixtures", import.meta.url));
const temporaryDirectories: string[] = [];

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const relativePath = path.join(prefix, entry.name);
      return entry.isDirectory() ? listFiles(root, relativePath) : [relativePath];
    }),
  );
  return files
    .flat()
    .map((file) => file.split(path.sep).join("/"))
    .sort();
}

function validFixture(): Record<string, unknown> {
  return {
    metadata: {
      application: "sonarr",
      apiVersion: "v3",
      version: "4.0.19.2979",
      endpoint: "/api/v3/system/status",
    },
    body: {
      appName: "Sonarr",
      version: "4.0.19.2979",
    },
  };
}

/**
 * Screens text with every rule but the one that free text is identifying, by
 * listing it as legacy text — so a test of the other screens reaches them.
 */
function screenAsListedText(texts: readonly string[]): void {
  validateSanitizedValue({ nested: texts }, "fixture", { text: texts });
}

function validate(value: unknown, relativePath = approvedFixtureInventory[0] ?? "") {
  return validateFixture(value, {
    fixtureRoot,
    filePath: path.join(fixtureRoot, relativePath),
  });
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("versioned fixture contract", () => {
  it("contains exactly the approved fixtures and validates every file", async () => {
    expect(approvedFixtureInventory).toEqual([
      "sonarr/v3/4.0.19.2979/system-status.json",
      "sonarr/v3/4.0.19.2979/series.json",
      "sonarr/v3/4.0.19.2979/series-lookup.json",
      "sonarr/v3/4.0.19.2979/episode.json",
      "sonarr/v3/4.0.19.2979/episodefile.json",
      "sonarr/v3/4.0.19.2979/rename.json",
      "sonarr/v3/4.0.19.2979/wanted-missing.json",
      "sonarr/v3/4.0.19.2979/wanted-cutoff.json",
      "sonarr/v3/4.0.19.2979/calendar.json",
      "sonarr/v3/4.0.19.2979/release.json",
      "sonarr/v3/4.0.19.2979/queue-status.json",
      "sonarr/v3/4.0.19.2979/queue.json",
      "sonarr/v3/4.0.19.2979/queue-details.json",
      "sonarr/v3/4.0.19.2979/manualimport.json",
      "sonarr/v3/4.0.19.2979/history.json",
      "sonarr/v3/4.0.19.2979/history-series.json",
      "sonarr/v3/4.0.19.2979/blocklist.json",
      "sonarr/v3/4.0.19.2979/health.json",
      "sonarr/v3/4.0.19.2979/command.json",
      "sonarr/v3/4.0.19.2979/diskspace.json",
      "sonarr/v3/4.0.19.2979/rootfolder.json",
      "sonarr/v3/4.0.19.2979/qualityprofile.json",
      "sonarr/v3/4.0.19.2979/qualitydefinition.json",
      "sonarr/v3/4.0.19.2979/language.json",
      "sonarr/v3/4.0.19.2979/tag.json",
      "sonarr/v3/4.0.19.2979/indexer.json",
      "sonarr/v3/4.0.19.2979/importlist.json",
      "sonarr/v3/4.0.19.2979/config-downloadclient.json",
      "sonarr/v3/4.0.19.2979/importlistexclusion-paged.json",
      "sonarr/v3/4.0.20.3014/qualityprofile.json",
      "sonarr/v3/4.0.20.3014/queue.json",
      "sonarr/v3/4.0.20.3014/queue-details.json",
      "sonarr/v3/4.0.20.3014/language.json",
      "radarr/v3/6.3.0.10514/system-status.json",
      "radarr/v3/6.3.0.10514/movie.json",
      "radarr/v3/6.3.0.10514/movie-lookup.json",
      "radarr/v3/6.3.0.10514/collection.json",
      "radarr/v3/6.3.0.10514/moviefile.json",
      "radarr/v3/6.3.0.10514/rename.json",
      "radarr/v3/6.3.0.10514/wanted-missing.json",
      "radarr/v3/6.3.0.10514/wanted-cutoff.json",
      "radarr/v3/6.3.0.10514/calendar.json",
      "radarr/v3/6.3.0.10514/release.json",
      "radarr/v3/6.3.0.10514/queue-status.json",
      "radarr/v3/6.3.0.10514/queue.json",
      "radarr/v3/6.3.0.10514/queue-details.json",
      "radarr/v3/6.3.0.10514/manualimport.json",
      "radarr/v3/6.3.0.10514/history.json",
      "radarr/v3/6.3.0.10514/history-movie.json",
      "radarr/v3/6.3.0.10514/blocklist.json",
      "radarr/v3/6.3.0.10514/health.json",
      "radarr/v3/6.3.0.10514/command.json",
      "radarr/v3/6.3.0.10514/diskspace.json",
      "radarr/v3/6.3.0.10514/rootfolder.json",
      "radarr/v3/6.3.0.10514/qualityprofile.json",
      "radarr/v3/6.3.0.10514/qualitydefinition.json",
      "radarr/v3/6.3.0.10514/language.json",
      "radarr/v3/6.3.0.10514/tag.json",
      "radarr/v3/6.3.0.10514/downloadclient.json",
      "radarr/v3/6.3.0.10514/config-downloadclient.json",
      "radarr/v3/6.3.0.10514/customformat.json",
      "radarr/v3/6.3.0.10514/exclusions-paged.json",
      "radarr/v3/6.4.4.10685/qualityprofile.json",
      "radarr/v3/6.4.4.10685/queue.json",
      "radarr/v3/6.4.4.10685/language.json",
      "lidarr/v1/3.1.6.5079/system-status.json",
      "lidarr/v1/3.1.6.5079/artist.json",
      "lidarr/v1/3.1.6.5079/artist-lookup.json",
      "lidarr/v1/3.1.6.5079/album.json",
      "lidarr/v1/3.1.6.5079/album-lookup.json",
      "lidarr/v1/3.1.6.5079/track.json",
      "lidarr/v1/3.1.6.5079/trackfile.json",
      "lidarr/v1/3.1.6.5079/wanted-missing.json",
      "lidarr/v1/3.1.6.5079/wanted-cutoff.json",
      "lidarr/v1/3.1.6.5079/calendar.json",
      "lidarr/v1/3.1.6.5079/queue-status.json",
      "lidarr/v1/3.1.6.5079/queue.json",
      "lidarr/v1/3.1.6.5079/queue-details.json",
      "lidarr/v1/3.1.6.5079/history.json",
      "lidarr/v1/3.1.6.5079/blocklist.json",
      "lidarr/v1/3.1.6.5079/health.json",
      "lidarr/v1/3.1.6.5079/command.json",
      "lidarr/v1/3.1.6.5079/diskspace.json",
      "lidarr/v1/3.1.6.5079/indexer.json",
      "lidarr/v1/3.1.6.5079/downloadclient.json",
      "lidarr/v1/3.1.6.5079/notification.json",
      "lidarr/v1/3.1.6.5079/importlist.json",
      "lidarr/v1/3.1.6.5079/metadata.json",
      "lidarr/v1/3.1.6.5079/qualityprofile.json",
      "lidarr/v1/3.1.6.5079/metadataprofile.json",
      "lidarr/v1/3.1.6.5079/customformat.json",
      "lidarr/v1/3.1.6.5079/releaseprofile.json",
      "lidarr/v1/3.1.6.5079/delayprofile.json",
      "lidarr/v1/3.1.6.5079/tag.json",
      "lidarr/v1/3.1.6.5079/rootfolder.json",
      "lidarr/v1/3.1.6.5079/remotepathmapping.json",
      "lidarr/v1/3.1.6.5079/importlistexclusion.json",
      "lidarr/v1/3.1.6.5079/rename.json",
      "lidarr/v1/3.1.6.5079/release.json",
      "lidarr/v1/3.1.6.5079/indexerflag.json",
      "lidarr/v1/3.1.6.5079/manualimport.json",
      "prowlarr/v1/2.5.2.5491/system-status.json",
      "prowlarr/v1/2.5.2.5491/indexer.json",
      "prowlarr/v1/2.5.2.5491/indexerstatus.json",
      "prowlarr/v1/2.5.2.5491/search.json",
      "prowlarr/v1/2.5.2.5491/history.json",
      "prowlarr/v1/2.5.2.5491/health.json",
      "prowlarr/v1/2.5.2.5491/command.json",
      "prowlarr/v1/2.5.2.5491/indexerstats.json",
      "prowlarr/v1/2.5.2.5491/applications.json",
      "prowlarr/v1/2.5.2.5491/notification.json",
      "prowlarr/v1/2.5.2.5491/appprofile.json",
      "prowlarr/v1/2.5.2.5491/tag.json",
    ]);
    await expect(listFiles(fixtureRoot)).resolves.toEqual([...approvedFixtureInventory].sort());

    const fixtures = await Promise.all(
      approvedFixtureInventory.map((relativePath) => loadFixture(fixtureRoot, relativePath)),
    );
    // Every file's declared metadata has to be the tuple and endpoint its own
    // path stands for; the loader refuses anything else.
    expect(fixtures.map(({ metadata }) => metadata)).toEqual(
      approvedFixtures.map(({ application, apiVersion, version, endpoint }) => ({
        application,
        apiVersion,
        version,
        endpoint,
      })),
    );
    expect(fixturePathFor("sonarr", "wanted/missing")).toBe(
      "sonarr/v3/4.0.19.2979/wanted-missing.json",
    );
    expect(() => fixturePathFor("prowlarr", "series")).toThrow("No approved fixture");
  });

  it("declares exactly the tuples the approved inventory holds", () => {
    // The contract's rules run as JavaScript and are declared for TypeScript in
    // a file beside them, so the two could disagree: a tuple added to the
    // declaration alone would type-check while the runtime contract refused it.
    // Keying by version makes the map exhaustive in both directions —
    // TypeScript refuses a missing key and an excess one, and a version is what
    // distinguishes one declared tuple from another — while each value has to
    // satisfy the declared tuple union, so an application or API label that
    // drifted there fails to compile. Comparing the map against the runtime
    // list is what catches drift the other way.
    const declared: Record<FixtureVersion, FixtureTuple> = {
      "4.0.19.2979": { application: "sonarr", apiVersion: "v3", version: "4.0.19.2979" },
      "4.0.20.3014": { application: "sonarr", apiVersion: "v3", version: "4.0.20.3014" },
      "6.3.0.10514": { application: "radarr", apiVersion: "v3", version: "6.3.0.10514" },
      "6.4.4.10685": { application: "radarr", apiVersion: "v3", version: "6.4.4.10685" },
      "3.1.6.5079": { application: "lidarr", apiVersion: "v1", version: "3.1.6.5079" },
      "2.5.2.5491": { application: "prowlarr", apiVersion: "v1", version: "2.5.2.5491" },
      "2.7.0.5723": { application: "prowlarr", apiVersion: "v1", version: "2.7.0.5723" },
    };

    expect(new Set(approvedFixtureTuples)).toEqual(new Set(Object.values(declared)));
    // The minimum is what every test that names no version is evidence for,
    // and it is the version the application descriptors record as supported.
    expect(minimumFixtureTuples).toEqual([
      declared["4.0.19.2979"],
      declared["6.3.0.10514"],
      declared["3.1.6.5079"],
      declared["2.5.2.5491"],
    ]);
  });

  it("rejects a fixture whose endpoint is not the one its file records", () => {
    const fixture = validFixture();
    (fixture.metadata as Record<string, unknown>).endpoint = "/api/v3/series";

    expect(() => validate(fixture)).toThrow("Fixture endpoint does not match its file");
  });

  it("accepts object or array response bodies and keeps status checks object-specific", () => {
    const collectionFixture = validFixture();
    (collectionFixture.metadata as Record<string, unknown>).endpoint = "/api/v3/series";
    collectionFixture.body = [{ title: "Example Series" }];

    expect(validate(collectionFixture, "sonarr/v3/4.0.19.2979/series.json").body).toEqual([
      { title: "Example Series" },
    ]);

    const statusFixture = validFixture();
    statusFixture.body = [];
    expect(() => validate(statusFixture)).toThrow("Fixture system-status body must be an object");
  });

  it("rejects malformed JSON and malformed or missing metadata", async () => {
    const temporaryRoot = await mkdtemp(path.join(tmpdir(), "mcp-arr-fixtures-"));
    temporaryDirectories.push(temporaryRoot);
    const relativePath = approvedFixtureInventory[0] ?? "";
    const fixturePath = path.join(temporaryRoot, relativePath);
    await mkdir(path.dirname(fixturePath), { recursive: true });
    await writeFile(fixturePath, "{", "utf8");
    await expect(loadFixture(temporaryRoot, relativePath)).rejects.toThrow(
      "Fixture is not valid JSON",
    );

    const duplicateVersion = JSON.stringify(validFixture()).replace(
      '"version":"4.0.19.2979"',
      '"version":"4.0.19.2979","\\u0076ersion":"4.0.19.2979"',
    );
    await writeFile(fixturePath, duplicateVersion, "utf8");
    await expect(loadFixture(temporaryRoot, relativePath)).rejects.toThrow(
      'Fixture contains duplicate JSON object key "version"',
    );

    expect(() => validate(null)).toThrow("Fixture must be a JSON object");
    expect(() => validate({ body: {} })).toThrow("Fixture metadata must be an object");
    for (const field of ["application", "apiVersion", "version", "endpoint"] as const) {
      const fixture = validFixture();
      const metadata = fixture.metadata as Record<string, unknown>;
      delete metadata[field];
      expect(() => validate(fixture)).toThrow(`metadata.${field} must be a non-empty string`);
    }
  });

  it("rejects unapproved tuples and path, API, endpoint, and body-version mismatches", () => {
    const unapproved = validFixture();
    (unapproved.metadata as Record<string, unknown>).version = "0.0.0";
    expect(() => validate(unapproved)).toThrow("Unapproved fixture tuple");

    expect(() => validate(validFixture(), "radarr/v3/4.0.19.2979/system-status.json")).toThrow(
      "Fixture application label does not match metadata",
    );
    expect(() => validate(validFixture(), "sonarr/v1/4.0.19.2979/system-status.json")).toThrow(
      "Fixture API label does not match metadata",
    );
    expect(() => validate(validFixture(), "sonarr/v3/4.0.19.1/system-status.json")).toThrow(
      "Fixture version label does not match metadata",
    );

    const endpointMismatch = validFixture();
    (endpointMismatch.metadata as Record<string, unknown>).endpoint = "/api/v1/system/status";
    expect(() => validate(endpointMismatch)).toThrow("Fixture endpoint must use");

    const unsafeEndpoint = validFixture();
    (unsafeEndpoint.metadata as Record<string, unknown>).endpoint = [
      "https:",
      "",
      "fixture.invalid",
      "api/v3/system/status",
    ].join("/");
    expect(() => validate(unsafeEndpoint)).toThrow("Fixture endpoint must use");

    const bodyMismatch = validFixture();
    (bodyMismatch.body as Record<string, unknown>).version = "4.0.19.1";
    expect(() => validate(bodyMismatch)).toThrow("Fixture body version does not match metadata");
  });

  it("rejects recursive secret-bearing keys", () => {
    for (const key of ["apiKey", "authorization", "password", "client_secret", "sessionToken"]) {
      const fixture = validFixture();
      (fixture.body as Record<string, unknown>).nested = [{ safe: { [key]: "placeholder" } }];
      expect(() => validate(fixture)).toThrow("Secret-bearing key is not allowed");
    }
  });

  it("rejects recursive identifying fields", () => {
    for (const key of [
      "host",
      "hostAddress",
      "hostname",
      "instance",
      "instanceName",
      "instanceType",
      "internalHost",
      "ip",
      "ipAddress",
      "user",
      "userAgent",
      "userId",
      "username",
    ]) {
      const fixture = validFixture();
      (fixture.body as Record<string, unknown>).nested = [{ safe: { [key]: "placeholder" } }];
      expect(() => validate(fixture)).toThrow("Identifying key is not allowed");
    }

    const metadataFixture = validFixture();
    (metadataFixture.metadata as Record<string, unknown>).hostname = "placeholder";
    expect(() => validate(metadataFixture)).toThrow("Identifying key is not allowed");
  });

  it("allows a media file name but still rejects a hostname wearing one", () => {
    expect(() =>
      screenAsListedText([
        "Season 01/Example Series - S01E01 - Example Pilot Bluray-1080p.mkv",
        "/media/example/movies/Example Movie (2021) Bluray-1080p.mkv",
        "Example Subtitle Track.srt",
      ]),
    ).not.toThrow();

    for (const disguised of [
      ["fixture", "example", "invalid", "mkv"].join("."),
      ["fixture", "example", "invalid"].join(".").concat(".mkv.bak"),
    ]) {
      const unsafe = validFixture();
      (unsafe.body as Record<string, unknown>).nested = [disguised];
      expect(() => validate(unsafe)).toThrow("Sensitive hostname is not allowed");
    }
  });

  it("allows schema path fields when their values are neutral", () => {
    const fixture = validFixture();
    (fixture.body as Record<string, unknown>).path = "/media/example";
    (fixture.body as Record<string, unknown>).rootFolderPath = "/media/example/example-1";

    expect(() => validate(fixture)).not.toThrow();
  });

  it("rejects identifying and sensitive value patterns", () => {
    const unsafeValues = [
      ["email address", ["fixture", "example.invalid"].join("@")],
      ["URL", ["https:", "", "fixture.invalid", "path"].join("/")],
      ["IP address", ["192", "0", "2", "1"].join(".")],
      ["IP address", ["2001", "db8", "", "1"].join(":")],
      ["hostname", ["fixture", "example", "invalid"].join(".")],
      ["internal hostname", ["local", "host"].join("")],
      ["home path", ["", "home", "fixture", "data"].join("/")],
      ["home path", ["", "Users", "fixture", "data"].join("/")],
      ["home path", ["", "root", "fixture"].join("/")],
      ["home path", ["~", "fixture", "data"].join("/")],
      ["workspace path", ["", "workspace", "fixture", "data"].join("/")],
      ["sensitive path", ["", "srv", "fixture", "data"].join("/")],
      ["sensitive path", ["", "media", "private", "data"].join("/")],
      ["Windows path", ["prefix=C:", "fixture", "data"].join("\\")],
      ["UNC path", `${"\\".repeat(2)}fixture\\share`],
      // A path arrives embedded in upstream free text as readily as it arrives
      // alone, and one behind a delimiter would otherwise read as ordinary text.
      ["workspace path", `detail=${["", "workspace", "fixture"].join("/")}`],
      ["sensitive path", `detail:${["", "srv", "fixture"].join("/")}`],
      ["sensitive path", `first,${["", "srv", "fixture"].join("/")}`],
      ["sensitive path", `first;${["", "srv", "fixture"].join("/")}`],
      ["sensitive path", `first|${["", "srv", "fixture"].join("/")}`],
    ] as const;

    for (const [description, unsafeValue] of unsafeValues) {
      const fixture = validFixture();
      (fixture.body as Record<string, unknown>).nested = [unsafeValue];
      expect(() => validate(fixture)).toThrow(`Sensitive ${description} is not allowed`);
      // A key is text the instance chose too, and is held to the same screens.
      // Which refusal fires is not the point — a key whose name is on the
      // identifying list is refused for that first — only that none passes.
      const keyed = validFixture();
      (keyed.body as Record<string, unknown>).nested = [{ [unsafeValue]: 1 }];
      expect(() => validate(keyed)).toThrow("is not allowed");
    }
  });

  it("refuses what identifies a library or its services, and accepts only the stand-ins", () => {
    // For each field, a real-looking value and one that merely mentions an
    // example: neither is a stand-in, and both are refused.
    const identifying: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["title", { title: "Love Begins in Another World" }],
      ["title", { title: "An Example of a Real Title" }],
      ["title", { originalTitle: "Another World" }],
      ["title", { sourceTitle: "Another World S01E01 1080p" }],
      ["title", { sceneName: "Another World S01E01" }],
      ["titles", { movieTitles: ["Example Title 1", "Another World"] }],
      ["sortTitle", { sortTitle: "example title of the world" }],
      ["cleanTitle", { cleanTitle: "lovebeginsinanotherworld" }],
      ["titleSlug", { titleSlug: "example-love-begins" }],
      ["overview", { overview: "A sanitized overview, but really: two strangers meet." }],
      ["network", { network: "Example Real Broadcaster" }],
      ["studio", { studio: "A Real Studio" }],
      ["service", { indexer: "Treasure Maps (Prowlarr)" }],
      ["service", { indexer: "Example of My Indexer" }],
      ["service", { downloadClient: "SABnzbd" }],
      ["service", { implementation: "Newznab", name: "My Private Tracker" }],
      ["service", { appProfileId: 1, name: "Example Tracker I Use" }],
      ["downloadId", { downloadId: "SABnzbd_nzo_8f2k1q" }],
      ["downloadId", { downloadId: "example-download-of-mine" }],
      ["downloadId", { torrentInfoHash: "0123456789abcdef0123456789abcdef01234567" }],
      ["externalId:tvdbId", { tvdbId: 469_794 }],
      ["externalId:tvdbId", { tvdbId: 200_001 }],
      ["externalId:tmdbId", { tmdbId: 11 }],
      ["externalId:tvMazeId", { tvMazeId: 65_001 }],
      ["externalId:tvRageId", { tvRageId: "12345" }],
      ["imdbId", { imdbId: "tt1234567" }],
      ["trailer", { youTubeTrailerId: "dQw4w9WgXcQ" }],
      ["genres", { genres: ["Drama", "Isekai Romance"] }],
      ["certification", { certification: "Kids 7+" }],
      ["tagLabel", { label: "private-tracker" }],
      ["tagLabel", { label: "example-of-mine" }],
      ["diskLabel", { path: "/media/example", label: "My Big Disk", freeSpace: 1 }],
      ["artwork", { coverType: "poster", url: "poster" }],
      ["artwork", { coverType: "poster", url: "/media/example/poster" }],
      ["path", { relativePath: "Season 01/Another World - S01E01.mkv" }],
      ["path", { path: "/media/example/series/Another World" }],
      ["path", { folderName: "Another World", name: "x" }],
      ["path", { folderName: "example-1", name: "Another World - S01E01" }],
      ["query", { query: "another world" }],
      ["guid", { guid: "example-indexer-a-1001" }],
      ["definition", { definitionName: "torrentleech" }],
      ["indexerUrls", { indexerUrls: ["example-tracker"] }],
      ["releaseGroup", { releaseGroup: "EXAMPLEGRP" }],
      ["releaseGroups", { releaseGroups: ["SubsPlease"] }],
      ["message", { message: "Indexers unavailable due to failures: Treasure Maps" }],
      ["message", { errorMessage: "Example client reported failure" }],
      ["messages", { messages: ["Not an upgrade for existing movie file"] }],
      ["message", { rejections: [{ reason: "Example of a reason", type: "permanent" }] }],
      ["mediaRunTime", { runTime: "45:12" }],
      ["mediaLanguages", { audioLanguages: "eng/jpn" }],
      ["mediaLanguages", { subtitles: "eng" }],
      ["formatName", { customFormats: [{ id: 1, name: "DV Boost" }] }],
      ["formatName", { format: 1, name: "Remux", score: 10 }],
      ["formatName", { implementation: "ReleaseTitleSpecification", negate: false, name: "x" }],
      ["profileName", { items: [], cutoff: 1, name: "Max Ultra HD" }],
      ["profileName", { enableRss: true, name: "Example of My Profile" }],
      // A quality group's label inside a profile is the operator's.
      ["profileGroup", { allowed: true, items: [], name: "My Private Collection" }],
      // Text no rule recognizes is identifying: a failure reason in history,
      // a profile's language, a field nobody has classified, and free text
      // under a key whose rule accepts only an enumeration word.
      ["text", { data: { reason: "The download of Another World failed" } }],
      ["language", { language: { id: 1, name: "English" } }],
      ["text", { someFieldNoOneHasSeen: "Another World" }],
      ["text", { status: "Another World is downloading" }],
      ["text", { indexerFlags: ["freeleech", "Another World only"] }],
      // Text is judged wherever it sits, lists of lists included.
      ["text", { newList: [["My Private Movie"]] }],
      ["text", { records: [{ notes: [[{ note: "My Private Movie" }]] }] }],
      // Only a whole date or a whole duration is one.
      ["text", { added: "2101-01-01T12:00 My Private Movie" }],
      ["text", { timeleft: "00:25:00 for My Private Movie" }],
      // A recognized value, not merely a recognized shape.
      ["text", { id: 1, name: "My Private Language", nameLower: "my private language" }],
      ["text", { id: 1, name: "English", nameLower: "my private language" }],
      ["text", { mediaInfo: { videoCodec: "My Private Film" } }],
      ["text", { status: "treasuremaps" }],
      ["text", { source: "MyPrivateTracker" }],
      ["text", { implementation: "My Private Film" }],
      ["text", { configContract: "TreasureMaps" }],
      ["text", { appName: "Treasuremaps" }],
      ["text", { name: "my private film", commandName: "my private film" }],
      ["text", { fields: [{ helpText: "My Private Movie" }] }],
    ];
    for (const [field, nested] of identifying) {
      const fixture = validFixture();
      (fixture.body as Record<string, unknown>).nested = [{ inner: nested }];
      expect(() => validate(fixture), JSON.stringify(nested)).toThrow(
        `Identifying ${field} is not neutralized at fixture.body.nested[0].inner`,
      );
    }

    // The exact forms a capture writes, the shared vocabularies, and the values
    // that say a field is unset all pass.
    const fixture = validFixture();
    (fixture.body as Record<string, unknown>).nested = [
      {
        title: "Example Title 1",
        movieTitles: ["Example Title 2"],
        sortTitle: "example title 1",
        cleanTitle: "exampletitle1",
        titleSlug: "example-title-1",
        overview: "A sanitized overview recorded only to fix the payload shape",
        network: "Example Network 1",
        studio: "Example Studio 1",
        indexer: "Example Service 1",
        downloadClient: "Example Service 2",
        downloadId: "example-download-1",
        torrentInfoHash: "example-download-1",
        tvdbId: 100_001,
        tmdbId: 200_001,
        tvMazeId: 0,
        tvRageId: null,
        imdbId: "tt0000001",
        youTubeTrailerId: "",
        genres: ["Example Genre 1", "Drama", "Science Fiction"],
        certification: "PG-13",
        ratings: { votes: 300, value: 7.5 },
        images: [{ coverType: "poster", url: "/media/example/artwork-1", remoteUrl: "" }],
        path: "/media/example/example-1/example-2",
        relativePath: "example-3/example-4.mkv",
        query: "example query 1",
        guid: "example-guid-1",
        definitionName: "example-definition-1",
        indexerUrls: ["example-indexer-url-1"],
        releaseGroup: "EXAMPLEGRP1",
        message: "Example message 1",
        messages: ["Example message 2"],
        rejections: [{ reason: "Example message 3", type: "permanent" }],
        mediaInfo: { runTime: "30:00", audioLanguages: "und", subtitles: "" },
        customFormats: [{ id: 1, name: "Example Format 1" }],
      },
      { id: 7, label: "example-tag-1" },
      { path: "/media/example", label: "Example Disk 1", freeSpace: 1 },
      { items: [], cutoff: 1, name: "HD-1080p" },
      { implementation: "Newznab", name: "Example Service 3" },
      { folderName: "example-5", name: "example-6" },
      // Structural: a quality's own title, a provider field's label and name,
      // a language's and a command's names.
      { quality: { id: 7, name: "Bluray-1080p" }, title: "Bluray-1080p" },
      { fields: [{ name: "apiPath", label: "API Path", value: "" }] },
      { id: 1, name: "English", nameLower: "english" },
      { name: "RefreshSeries", commandName: "Refresh Series" },
    ];
    expect(() => validate(fixture)).not.toThrow();

    // A legacy value is accepted only in the file it is listed against.
    const legacy = validFixture();
    (legacy.metadata as Record<string, unknown>).endpoint = "/api/v3/indexer";
    legacy.body = [{ implementation: "Newznab", name: "Example Usenet Indexer" }];
    expect(() => validate(legacy, fixturePathFor("sonarr", "indexer"))).not.toThrow();
    (legacy.metadata as Record<string, unknown>).endpoint = "/api/v3/tag";
    expect(() => validate(legacy, fixturePathFor("sonarr", "tag"))).toThrow(
      "Identifying service is not neutralized",
    );
  });

  it("refuses text at the root of a body", () => {
    const fixture = validFixture();
    (fixture.metadata as Record<string, unknown>).endpoint = "/api/v3/tag";
    fixture.body = ["My Private Movie"];
    expect(() => validate(fixture, fixturePathFor("sonarr", "tag"))).toThrow(
      "Identifying text is not neutralized at fixture.body[0]",
    );
    fixture.body = [["My Private Movie"]];
    expect(() => validate(fixture, fixturePathFor("sonarr", "tag"))).toThrow(
      "Identifying text is not neutralized at fixture.body[0][0]",
    );
  });

  it("is lenient only to a listed minimum fixture validated with its legacy list", () => {
    const codexExample = {
      ratings: { imdb: { votes: "8123", value: "8.9" } },
      language: { id: 7 },
      runtime: { value: 123 },
    };
    const atMinimum = (marked: boolean) => ({
      metadata: {
        application: "sonarr",
        apiVersion: "v3",
        version: "4.0.19.2979",
        endpoint: "/api/v3/qualityprofile",
        ...(marked ? { capturedBy } : {}),
      },
      body: [codexExample],
    });
    const file = path.join(fixtureRoot, fixturePathFor("sonarr", "qualityprofile"));

    // Pre-existing evidence, read with its legacy list: its facts are as recorded.
    expect(() => validateFixture(atMinimum(false), { fixtureRoot, filePath: file })).not.toThrow();
    // Anything else at the minimum — a capture's own check included — is strict.
    expect(() =>
      validateFixture(atMinimum(false), { fixtureRoot, filePath: file, legacy: false }),
    ).toThrow(/is not neutralized|carries no capture provenance/u);
    expect(() =>
      validateFixture(
        { ...atMinimum(false), body: [] },
        { fixtureRoot, filePath: file, legacy: false },
      ),
    ).toThrow("carries no capture provenance");
    expect(() =>
      validateFixture(atMinimum(true), { fixtureRoot, filePath: file, legacy: false }),
    ).toThrow(/Identifying (?:ratings|language|runtime) is not neutralized/u);
  });

  it("lists exactly the minimum fixtures recorded before captures neutralized anything", () => {
    // A minimum fixture added later has no entry, and is held to the strict
    // screen with provenance like any capture; listing one is a decision.
    // Lidarr's minimum was first recorded by the neutralizing capture, so none
    // of its fixtures predates it.
    const recordedBeforeCapture: readonly string[] = ["sonarr", "radarr", "prowlarr"];
    const minimum = approvedFixtures
      .filter(
        (fixture) =>
          recordedBeforeCapture.includes(fixture.application) &&
          minimumFixtureTuples.some(
            (tuple) =>
              tuple.application === fixture.application && tuple.version === fixture.version,
          ),
      )
      .map((fixture) => fixture.relativePath)
      .sort();
    expect(Object.keys(legacyStandIns).sort()).toEqual(minimum);
  });

  it("recognizes exactly the languages the applications' own language routes list", async () => {
    const recorded = new Set<string>();
    for (const [application, version] of [
      ["sonarr", "4.0.20.3014"],
      ["radarr", "6.4.4.10685"],
    ] as const) {
      const relativePath =
        application === "sonarr"
          ? fixturePathFor("sonarr", "language", { version: "4.0.20.3014" })
          : fixturePathFor("radarr", "language", { version: "6.4.4.10685" });
      const { body } = await loadFixture<{ name: string }[]>(fixtureRoot, relativePath);
      expect(body.length, `${application} ${version}`).toBeGreaterThan(40);
      for (const language of body) {
        recorded.add(language.name);
      }
    }
    expect([...shippedLanguages].sort()).toEqual([...recorded].sort());
  });

  it("holds a newer version's fixture to shifted dates, years, and example languages", () => {
    // Any route approved at the newer version will do; the screen reads the body.
    const fixtureAt = (version: string, row: Record<string, unknown>) => ({
      metadata: {
        application: "sonarr",
        apiVersion: "v3",
        version,
        endpoint: "/api/v3/qualityprofile",
        capturedBy,
      },
      body: [row],
    });
    // A newer fixture says a capture wrote it; a minimum's predates the mark.
    const { capturedBy: _mark, ...unmarked } = fixtureAt("4.0.20.3014", {}).metadata;
    expect(() =>
      validate(
        { metadata: unmarked, body: [] },
        fixturePathFor("sonarr", "qualityprofile", { version: "4.0.20.3014" }),
      ),
    ).toThrow("carries no capture provenance");
    expect(() =>
      validate(
        { metadata: { ...unmarked, version: "4.0.19.2979" }, body: [] },
        fixturePathFor("sonarr", "qualityprofile"),
      ),
    ).not.toThrow();
    const shifted = {
      ratings: { votes: 0, value: 0 },
      popularity: 0,
      added: "2251-06-09T06:47:10Z",
      episode: { airDate: "2251-06-10" },
      series: { year: 2251, originalLanguage: { id: 0, name: "Example Language 1" } },
      languages: [{ id: 0, name: "Example Language 1" }],
    };
    expect(() =>
      validate(
        fixtureAt("4.0.20.3014", shifted),
        fixturePathFor("sonarr", "qualityprofile", { version: "4.0.20.3014" }),
      ),
    ).not.toThrow();

    const unshifted: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["Date is not shifted", { ...shifted, added: "2026-11-06T06:47:10Z" }],
      ["Date is not shifted", { ...shifted, episode: { airDate: "2025-11-21" } }],
      ["Identifying year is not neutralized", { ...shifted, series: { year: 2025 } }],
      [
        "Identifying ratings is not neutralized",
        { ...shifted, ratings: { votes: 8_123, value: 8.9 } },
      ],
      ["Identifying popularity is not neutralized", { ...shifted, popularity: 12.5 }],
      ["Identifying runtime is not neutralized", { ...shifted, runtime: 24 }],
      ["Identifying airTime is not neutralized", { ...shifted, airTime: "21:30" }],
      ["Identifying year is not neutralized", { ...shifted, year: "1984" }],
      ["Identifying runtime is not neutralized", { ...shifted, runtime: "24" }],
      ["Identifying runtime is not neutralized", { ...shifted, runtime: [24] }],
    ];
    for (const [refusal, row] of unshifted) {
      expect(
        () =>
          validate(
            fixtureAt("4.0.20.3014", row),
            fixturePathFor("sonarr", "qualityprofile", { version: "4.0.20.3014" }),
          ),
        JSON.stringify(row),
      ).toThrow(refusal);
      // The minimum's fixtures were recorded before dates were shifted, and
      // their tests are written against the dates they hold.
      expect(() =>
        validate(fixtureAt("4.0.19.2979", row), fixturePathFor("sonarr", "qualityprofile")),
      ).not.toThrow();
    }

    // Every leaf under a language is the language, and a language that is not
    // an example is refused at every version unless the one fixture it was
    // recorded in lists it.
    for (const row of [
      { ...shifted, languages: [{ id: 8, name: "Japanese" }] },
      { ...shifted, series: { originalLanguage: { id: 8, name: "Japanese" } } },
    ]) {
      for (const [version, file] of [
        ["4.0.20.3014", fixturePathFor("sonarr", "qualityprofile", { version: "4.0.20.3014" })],
        ["4.0.19.2979", fixturePathFor("sonarr", "qualityprofile")],
      ] as const) {
        expect(() => validate(fixtureAt(version, row), file), version).toThrow(
          /Identifying languages? is not neutralized/u,
        );
      }
    }
  });

  it("keeps a relative path a name rather than a path", () => {
    // The boundary the path screens anchor on never includes a character a path
    // segment can end in, so an ordinary relative file name still passes.
    const texts = [
      "Season 01/Example Series - S01E01 - Example Pilot Bluray-1080p.mkv",
      "Example Movie (2021)/Example Movie (2021) Bluray-1080p.mkv",
    ];

    expect(() => screenAsListedText(texts)).not.toThrow();
  });
});

describe("fixtures recorded at more than one version", () => {
  const minimumRoutes = ["system/status", "tag"];
  const recorded: Record<string, RecordedApplication> = {
    sonarr: {
      apiVersion: "v3",
      minimum: "4.0.19.2979",
      routes: { "4.0.19.2979": minimumRoutes, "4.0.20.3014": ["tag", "series/lookup"] },
    },
    radarr: { apiVersion: "v3", minimum: "6.3.0.10514", routes: { "6.3.0.10514": ["tag"] } },
  };

  it("records a newer version's routes under that version, beside the minimum's", () => {
    const inventory = createFixtureInventory(recorded);

    expect(inventory.inventory).toEqual([
      "sonarr/v3/4.0.19.2979/system-status.json",
      fixturePathFor("sonarr", "tag"),
      "sonarr/v3/4.0.20.3014/tag.json",
      "sonarr/v3/4.0.20.3014/series-lookup.json",
      "radarr/v3/6.3.0.10514/tag.json",
    ]);
    expect(inventory.fixtures.find(({ version }) => version === "4.0.20.3014")).toMatchObject({
      application: "sonarr",
      apiVersion: "v3",
      route: "tag",
      endpoint: "/api/v3/tag",
    });
    expect(inventory.minimumTuples).toEqual([
      { application: "sonarr", apiVersion: "v3", version: "4.0.19.2979" },
      { application: "radarr", apiVersion: "v3", version: "6.3.0.10514" },
    ]);
    expect(inventory.tuples).toHaveLength(3);
  });

  it("resolves the minimum's fixture unless a test names another version", () => {
    const inventory = createFixtureInventory(recorded);

    // A route recorded at both versions still resolves to the minimum's by
    // default, so recording a newer body never changes what an existing test
    // reads.
    expect(inventory.pathFor("sonarr", "tag")).toBe(fixturePathFor("sonarr", "tag"));
    expect(inventory.pathFor("sonarr", "tag", { version: "4.0.19.2979" })).toBe(
      fixturePathFor("sonarr", "tag"),
    );
    expect(inventory.pathFor("sonarr", "tag", { version: "4.0.20.3014" })).toBe(
      "sonarr/v3/4.0.20.3014/tag.json",
    );
    // A route recorded only at a newer version is never handed to a test that
    // did not ask for that version: it is no evidence about the minimum.
    expect(() => inventory.pathFor("sonarr", "series/lookup")).toThrow(
      "No approved fixture for sonarr series/lookup",
    );
    expect(inventory.pathFor("sonarr", "series/lookup", { version: "4.0.20.3014" })).toBe(
      "sonarr/v3/4.0.20.3014/series-lookup.json",
    );
    expect(() => inventory.pathFor("sonarr", "system/status", { version: "4.0.20.3014" })).toThrow(
      "No approved fixture for sonarr system/status at 4.0.20.3014",
    );
    expect(() => inventory.pathFor("sonarr", "tag", { version: "4.0.21.1" })).toThrow(
      "No approved fixture for sonarr tag at 4.0.21.1",
    );
  });

  it("selects a capture's fixture from the version the instance reports", () => {
    const inventory = createFixtureInventory(recorded);

    expect(inventory.forReportedVersion("sonarr", "tag", "4.0.20.3014")).toEqual({
      kind: "approved",
      fixture: expect.objectContaining({ relativePath: "sonarr/v3/4.0.20.3014/tag.json" }),
    });
    expect(inventory.forReportedVersion("sonarr", "tag", "4.0.19.2979")).toEqual({
      kind: "approved",
      fixture: expect.objectContaining({ relativePath: fixturePathFor("sonarr", "tag") }),
    });
    expect(inventory.forReportedVersion("sonarr", "system/status", "4.0.20.3014")).toEqual({
      kind: "route-not-recorded-at-version",
      routeVersions: ["4.0.19.2979"],
    });
    for (const reported of ["4.0.21.1", undefined]) {
      expect(inventory.forReportedVersion("sonarr", "tag", reported)).toEqual({
        kind: "unrecorded-version",
        recordedVersions: ["4.0.19.2979", "4.0.20.3014"],
      });
    }
  });

  it("refuses a record that breaks one fixture per application, version and route", () => {
    expect(() =>
      createFixtureInventory({
        sonarr: {
          apiVersion: "v3",
          minimum: "4.0.19.2979",
          routes: { "4.0.19.2979": ["tag", "tag"] },
        },
      }),
    ).toThrow("Fixture is approved twice: sonarr/v3/4.0.19.2979/tag.json");
    expect(() =>
      createFixtureInventory({
        sonarr: { apiVersion: "v3", minimum: "4.0.19.2979", routes: { "4.0.20.3014": ["tag"] } },
      }),
    ).toThrow("sonarr records no routes at its minimum version 4.0.19.2979");
    expect(() =>
      createFixtureInventory({
        sonarr: { apiVersion: "v3", minimum: "4.0.19.2979", routes: { "4.0.19.2979": [] } },
      }),
    ).toThrow("sonarr records no routes at its minimum version 4.0.19.2979");
    // A malformed label is refused even where there is no other version to
    // order it against.
    expect(() =>
      createFixtureInventory({
        sonarr: { apiVersion: "v3", minimum: "invalid", routes: { invalid: ["tag"] } },
      }),
    ).toThrow("Recorded fixture version is not a dotted numeric version: invalid");
    // A version beside the minimum is a newer one by definition; an older one
    // would be a minimum nobody lowered deliberately.
    expect(() =>
      createFixtureInventory({
        sonarr: {
          apiVersion: "v3",
          minimum: "4.0.19.2979",
          routes: { "4.0.19.2979": ["tag"], "4.0.9.2000": [] },
        },
      }),
    ).toThrow("sonarr 4.0.9.2000 is recorded beside its minimum 4.0.19.2979 but is not newer");
    expect(() =>
      createFixtureInventory({
        sonarr: {
          apiVersion: "v3",
          minimum: "4.0.19.2979",
          routes: { "4.0.19.2979": ["tag"], "4.0.20-beta": [] },
        },
      }),
    ).toThrow("Recorded fixture version is not a dotted numeric version: 4.0.20-beta");
  });

  it("holds the real record's newer versions to the routes approved there", () => {
    expect(fixturePathFor("sonarr", "tag")).toBe(
      fixturePathFor("sonarr", "tag", { version: "4.0.19.2979" }),
    );
    expect(() => fixturePathFor("sonarr", "tag", { version: "4.0.20.3014" })).toThrow(
      "No approved fixture for sonarr tag at 4.0.20.3014",
    );
    // The version is typed by the application it is passed with, so a version
    // another application records at does not compile, let alone resolve.
    // @ts-expect-error 6.3.0.10514 is a Radarr version.
    expect(() => fixturePathFor("sonarr", "tag", { version: "6.3.0.10514" })).toThrow();
    expect(captureTargetFor("radarr", "tag", "6.4.4.10685")).toEqual({
      kind: "route-not-recorded-at-version",
      routeVersions: ["6.3.0.10514"],
    });
    expect(captureTargetFor("prowlarr", "tag", "2.6.0.1")).toEqual({
      kind: "unrecorded-version",
      recordedVersions: ["2.5.2.5491", "2.7.0.5723"],
    });

    // A newer version's tuple is approved, so a fixture labelled with it gets
    // as far as the route check — and is refused there until its route is.
    const newer = validFixture();
    Object.assign(newer.metadata as Record<string, unknown>, { version: "4.0.20.3014" });
    Object.assign(newer.body as Record<string, unknown>, { version: "4.0.20.3014" });
    expect(() => validate(newer, "sonarr/v3/4.0.20.3014/system-status.json")).toThrow(
      "Fixture is not in the approved inventory: sonarr/v3/4.0.20.3014/system-status.json",
    );
    // And a body recorded at the minimum cannot be filed under a newer version.
    expect(() => validate(validFixture(), "sonarr/v3/4.0.20.3014/system-status.json")).toThrow(
      "Fixture version label does not match metadata",
    );
  });
});

/** Every string a body holds, with the key, object, and container it sits in, as the screen reads it. */
function* stringsOf(
  value: unknown,
  at: {
    key?: string | undefined;
    parent?: Record<string, unknown>;
    container?: string | undefined;
  } = {},
): Generator<{
  key: string;
  parent: Record<string, unknown>;
  container: string | undefined;
  value: string;
}> {
  if (Array.isArray(value)) {
    for (const item of value) {
      yield* stringsOf(item, at);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(record)) {
      yield* stringsOf(child, { key, parent: record, container: at.key });
    }
    return;
  }
  if (typeof value === "string" && at.key !== undefined) {
    yield { key: at.key, parent: at.parent ?? {}, container: at.container, value };
  }
}

function sanitizeAs(application: string | undefined, body: unknown): unknown {
  return createSanitizer(
    validateSanitizedValue,
    (message) => {
      throw new Error(message);
    },
    application,
  ).sanitize(body);
}

describe("words keyed by the applications that ship them", () => {
  it("holds every listed word a recorded fixture carries to its own application's list", async () => {
    // The fixtures are evidence about what each application sends, never the
    // source of a membership: this catches a narrowing a real body contradicts.
    let listed = 0;
    for (const fixture of approvedFixtures) {
      const { body } = await loadFixture(fixtureRoot, fixture.relativePath);
      for (const { key, parent, container, value } of stringsOf(body)) {
        const applications = structuralApplicationsOf(key, parent, container, value);
        if (applications.length > 0) {
          listed += 1;
          expect(applications, `${fixture.relativePath}: ${key} = ${value}`).toContain(
            fixture.application,
          );
        }
      }
    }
    expect(listed).toBeGreaterThan(500);
  });

  it("lists no word twice for one application in one list", () => {
    for (const [list, groups] of Object.entries(listedVocabularies)) {
      for (const application of fixtureApplications) {
        const words = groups
          .filter(([applications]) => applications.includes(application))
          .flatMap(([, listedWords]) => listedWords);
        const repeated = words.filter((word, index) => words.indexOf(word) !== index);
        expect(repeated, `${list} for ${application}`).toEqual([]);
      }
    }
    expect(Object.keys(listedVocabularies).length).toBeGreaterThan(30);
  });

  // A word only Lidarr ships, in each field it is listed for, and words every
  // application ships.
  const lidarrOnly: ReadonlyArray<Record<string, unknown>> = [
    { trackedDownloadState: "importFailed" },
    { eventType: "trackFileImported" },
    { protocol: "TorrentDownloadProtocol" },
    { status: "Pseudo-Release" },
    { monitorNewItems: "new" },
    { coverType: "disc" },
    { albumType: "EP" },
    { secondaryTypes: ["Audio drama"] },
    { source: "FpcalcCheck" },
    { appName: "Lidarr" },
    { name: "RefreshArtist", commandName: "Refresh Artist" },
    { quality: { id: 6, name: "FLAC" } },
    { mediaInfo: { audioCodec: "OPUS" } },
    { implementation: "Subsonic" },
    { albumType: { id: 1, name: "EP" } },
    { releaseStatus: { id: 3, name: "Pseudo-Release" } },
    { id: 1, name: "Freeleech", nameLower: "freeleech" },
  ];
  const everyApplication: ReadonlyArray<Record<string, unknown>> = [
    { trigger: "manual" },
    { sortDirection: "descending" },
    { status: "completed" },
    { name: "CheckHealth", commandName: "Check Health" },
  ];
  const otherApplications = fixtureApplications.filter((application) => application !== "lidarr");

  it("admits a word only Lidarr ships in a body labelled Lidarr alone", () => {
    expect(otherApplications).toEqual(["sonarr", "radarr", "prowlarr"]);
    for (const record of lidarrOnly) {
      const body = [record];
      const label = JSON.stringify(record);
      expect(
        () => validateSanitizedValue(body, "body", undefined, { application: "lidarr" }),
        label,
      ).not.toThrow();
      expect(sanitizeAs("lidarr", body), label).toEqual(body);
      for (const application of otherApplications) {
        expect(
          () => validateSanitizedValue(body, "body", undefined, { application }),
          `${application} ${label}`,
        ).toThrow(/Identifying text is not neutralized/u);
        const written = sanitizeAs(application, body);
        expect(JSON.stringify(written), `${application} ${label}`).toMatch(/Example text \d+/u);
        expect(() =>
          validateSanitizedValue(written, "body", undefined, { application }),
        ).not.toThrow();
      }
    }
    // And through a whole fixture, labelled with an application that does not ship it.
    const sonarr = validFixture();
    (sonarr.body as Record<string, unknown>).nested = [{ trackedDownloadState: "importFailed" }];
    expect(() => validate(sonarr)).toThrow("Identifying text is not neutralized");
  });

  it("admits a word every application ships in a body labelled with any of them", () => {
    for (const record of everyApplication) {
      for (const application of fixtureApplications) {
        const body = [record];
        expect(
          () => validateSanitizedValue(body, "body", undefined, { application }),
          `${application} ${JSON.stringify(record)}`,
        ).not.toThrow();
        expect(sanitizeAs(application, body)).toEqual(body);
      }
    }
  });

  it("admits no listed word in a body no application is named for", () => {
    expect(() => validateSanitizedValue([{ trigger: "manual" }], "body")).toThrow(
      "Identifying text is not neutralized",
    );
  });

  it("accepts Lidarr as the application a body is labelled with", () => {
    const metadata = { metadata: { application: "lidarr", apiVersion: "v1", capturedBy } };
    expect(() =>
      validateSanitizedValue(metadata, "fixture", undefined, { application: "lidarr" }),
    ).not.toThrow();
    expect(fixtureApplications).toContain("lidarr");
  });
});

describe("a file's extension and the hostname screen", () => {
  it("covers the audio files Lidarr imports as well as video and subtitle files", () => {
    expect(keptFileExtensions).toEqual(
      expect.arrayContaining(["mkv", "srt", "flac", "mp3", "aiff"]),
    );
  });

  for (const extension of keptFileExtensions) {
    // Digit-bearing extensions such as `.mp3` do not read as a hostname, and
    // must be refused all the same: as a key, a file's name is not a field's.
    const fileName = `PrivateTrack.${extension}`;

    it(`refuses and replaces a file name ending in .${extension}, as a key and as a value`, () => {
      const bodies = [
        { [fileName]: 42 },
        { nested: { [fileName]: { id: 1 } } },
        { note: fileName },
        { relativePath: fileName },
        { path: `/media/example/${fileName}` },
      ];
      for (const body of bodies) {
        const label = `.${extension} ${JSON.stringify(body)}`;
        for (const application of fixtureApplications) {
          expect(
            () => validateSanitizedValue(body, "body", undefined, { application }),
            `${application} ${label}`,
          ).toThrow(/is not allowed|is not neutralized/u);
          const written = sanitizeAs(application, body);
          expect(JSON.stringify(written), `${application} ${label}`).not.toMatch(/private/iu);
          expect(() =>
            validateSanitizedValue(written, "body", undefined, { application }),
          ).not.toThrow();
        }
      }
    });
  }

  it("refuses and replaces every key that is not a field's name", () => {
    for (const key of [
      "My Private Movie",
      "private-movie",
      "private.movie",
      "Private/Movie",
      "1st",
    ]) {
      for (const application of fixtureApplications) {
        const body = [{ id: 1, [key]: { id: 2 } }];
        expect(
          () => validateSanitizedValue(body, "body", undefined, { application }),
          `${application} ${key}`,
        ).toThrow("is not allowed");
        const written = sanitizeAs(application, body);
        expect(written, `${application} ${key}`).toEqual([{ id: 1, exampleKey1: { id: 2 } }]);
        expect(() =>
          validateSanitizedValue(written, "body", undefined, { application }),
        ).not.toThrow();
      }
    }
  });

  for (const extension of keptFileExtensions) {
    it(`accepts a stand-in path ending in .${extension}`, () => {
      const body = {
        path: `/media/example/example-1/example-2.${extension}`,
        relativePath: `example-1/example-2.${extension}`,
      };
      for (const application of fixtureApplications) {
        expect(() =>
          validateSanitizedValue(body, "body", undefined, { application }),
        ).not.toThrow();
        // A capture writes it afresh, in the same form, extension and all.
        const written = sanitizeAs(application, body) as Record<string, string>;
        expect(written.path).toMatch(
          new RegExp(`^/media/example(?:/example-\\d+)+\\.${extension}$`, "u"),
        );
        expect(written.relativePath).toMatch(
          new RegExp(`^example-\\d+/example-\\d+\\.${extension}$`, "u"),
        );
        expect(() =>
          validateSanitizedValue(written, "body", undefined, { application }),
        ).not.toThrow();
      }
    });
  }
});

describe("a listed word that reads as a host", () => {
  const hostnameScreens = new Set(["hostname", "internal hostname"]);
  // A word a hostname screen trips, and no other: every other screen still
  // applies to a listed word, so a word another trips is refused wherever it is.
  const readsAsHost = (word: string) => {
    const screens = sensitiveScreensOf(word);
    return screens.length > 0 && screens.every((screen) => hostnameScreens.has(screen));
  };

  /** Where a descriptor key's word sits in a provider's settings schema. */
  const descriptorPlacement = (key: string, word: string): Record<string, unknown> => {
    switch (key) {
      case "optionName":
        return { selectOptions: [{ value: 0, name: word }] };
      case "optionHint":
        return { selectOptions: [{ value: 0, name: "", hint: word }] };
      case "name":
        return { fields: [{ order: 0, name: word }] };
      default:
        return { fields: [{ order: 0, name: "", [key]: word }] };
    }
  };

  // One case per word where it sits, listed for every application any group lists it for.
  const cases = [
    ...new Map(
      providerVocabularies
        .flatMap(({ implementations, descriptorText }) => [
          ...Object.entries(descriptorText).flatMap(([key, words]) =>
            words.filter(readsAsHost).map((word) => ({
              list: `descriptor ${key}`,
              word,
              record: descriptorPlacement(key, word),
            })),
          ),
          ...Object.entries(implementations).flatMap(([implementation, { names }]) =>
            names.filter(readsAsHost).map((word) => ({
              list: "implementationName",
              word,
              record: { implementation, implementationName: word },
            })),
          ),
        ])
        .map((entry) => [JSON.stringify(entry.record), entry]),
    ).values(),
  ].map((entry) => ({
    ...entry,
    applications: providerVocabularies
      .filter(({ implementations, descriptorText }) =>
        entry.list === "implementationName"
          ? implementations[String(entry.record.implementation)]?.names.includes(entry.word) ===
            true
          : descriptorText[entry.list.slice("descriptor ".length)]?.includes(entry.word) === true,
      )
      .flatMap(({ applications }) => applications),
  }));

  it("finds the words that read as a host only in the settings schemas and provider names", () => {
    // Every other closed list holds no such word, so the cases below are all of them.
    const elsewhere = Object.entries(listedVocabularies)
      .filter(([list]) => !list.startsWith("descriptor "))
      .flatMap(([list, groups]) =>
        groups.flatMap(([, words]) => words.filter(readsAsHost).map((word) => `${list}: ${word}`)),
      );
    expect(elsewhere).toEqual([]);
    expect(cases.map(({ word }) => word)).toEqual(
      expect.arrayContaining([
        "tvshow.nfo with full series metadata",
        "Use movie.nfo",
        "album.nfo",
        "artist.nfo",
        "ntfy.sh",
        "Last.fm Tag",
        "seedCriteria.seedRatio",
      ]),
    );
  });

  for (const { list, applications, word, record } of cases) {
    it(`keeps ${list} ${JSON.stringify(word)} in its schema context, and refuses it elsewhere`, () => {
      for (const application of fixtureApplications) {
        const body = [record];
        const label = `${application} ${JSON.stringify(body)}`;
        if (applications.includes(application)) {
          expect(
            () => validateSanitizedValue(body, "body", undefined, { application }),
            label,
          ).not.toThrow();
          expect(sanitizeAs(application, body), label).toEqual(body);
        } else {
          expect(
            () => validateSanitizedValue(body, "body", undefined, { application }),
            label,
          ).toThrow(/is not allowed|is not neutralized/u);
          expect(JSON.stringify(sanitizeAs(application, body)), label).not.toContain(word);
        }
        // Outside its context, as free text or as a key, it is a host like any other.
        for (const outside of [{ note: word }, { [word]: 1 }]) {
          expect(
            () => validateSanitizedValue([outside], "body", undefined, { application }),
            `${application} ${JSON.stringify(outside)}`,
          ).toThrow(/is not allowed/u);
          expect(JSON.stringify(sanitizeAs(application, [outside]))).not.toContain(word);
        }
      }
    });
  }
});

describe("text a fact keeps, and a fixture's own labels, keyed by application", () => {
  // A rating's kind, at the depths the applications write a rating at.
  const ratings: ReadonlyArray<Record<string, unknown>> = [
    { ratings: { votes: 0, value: 0, type: "critic" } },
    { movie: { ratings: { imdb: { votes: 0, value: 0, type: "user" } } } },
    { records: [{ ratings: [{ tmdb: { type: "critic" } }] }] },
  ];

  it("keeps a rating's kind only for an application that writes one", () => {
    for (const application of [...fixtureApplications, undefined]) {
      const writesKind = application !== undefined && application !== "lidarr";
      for (const record of ratings) {
        const body = [record];
        const label = `${application ?? "no application"} ${JSON.stringify(record)}`;
        const screen = () =>
          validateSanitizedValue(
            body,
            "body",
            undefined,
            application === undefined ? {} : { application },
          );
        const written = sanitizeAs(application, body);
        if (writesKind) {
          expect(screen, label).not.toThrow();
          expect(written, label).toEqual(body);
        } else {
          expect(screen, label).toThrow("Identifying ratings is not neutralized");
          expect(JSON.stringify(written), label).not.toMatch(/critic|user/u);
          expect(() =>
            validateSanitizedValue(
              written,
              "body",
              undefined,
              application === undefined ? {} : { application },
            ),
          ).not.toThrow();
        }
      }
    }
  });

  it("holds a newer fixture's facts to its own application's kinds", () => {
    const fixture = {
      metadata: {
        application: "sonarr",
        apiVersion: "v3",
        version: "4.0.20.3014",
        endpoint: "/api/v3/qualityprofile",
        capturedBy,
      },
      body: [{ ratings: { votes: 0, value: 0, type: "critic" } }],
    };
    expect(() =>
      validate(fixture, fixturePathFor("sonarr", "qualityprofile", { version: "4.0.20.3014" })),
    ).not.toThrow();
  });

  it("accepts in a fixture's metadata only its own application and API version", () => {
    const metadataOf = (application: string, apiVersion: string) => ({
      metadata: { application, apiVersion },
    });
    for (const [application, apiVersion] of [
      ["sonarr", "v3"],
      ["radarr", "v3"],
      ["prowlarr", "v1"],
      ["lidarr", "v1"],
    ] as const) {
      expect(() =>
        validateSanitizedValue(metadataOf(application, apiVersion), "fixture", undefined, {
          application,
        }),
      ).not.toThrow();
      for (const other of fixtureApplications.filter((name) => name !== application)) {
        expect(() =>
          validateSanitizedValue(metadataOf(other, apiVersion), "fixture", undefined, {
            application,
          }),
        ).toThrow("Identifying text is not neutralized");
      }
      const otherVersion = apiVersion === "v3" ? "v1" : "v3";
      expect(() =>
        validateSanitizedValue(metadataOf(application, otherVersion), "fixture", undefined, {
          application,
        }),
      ).toThrow("Identifying text is not neutralized");
    }
  });
});

describe("every word only Lidarr ships, where it sits", () => {
  /** Where a word of each list sits in a body, by the list's name in `listedVocabularies`. */
  const placementOf = (list: string, word: string): Record<string, unknown> | undefined => {
    if (list.startsWith("enum ")) {
      return { [list.slice("enum ".length)]: word };
    }
    if (list.startsWith("descriptor ")) {
      const key = list.slice("descriptor ".length);
      switch (key) {
        case "optionName":
          return { selectOptions: [{ value: 0, name: word }] };
        case "optionHint":
          return { selectOptions: [{ value: 0, name: "", hint: word }] };
        case "name":
          return { fields: [{ order: 0, name: word }] };
        default:
          return { fields: [{ order: 0, name: "", [key]: word }] };
      }
    }
    switch (list) {
      case "application":
        return { appName: word };
      case "healthCheck":
        return { source: word };
      case "command":
        return { name: word, commandName: word.replace(/(?<=[a-z0-9])(?=[A-Z])/gu, " ") };
      case "sortKey":
        return { sortKey: word };
      case "quality":
        return { quality: { id: 1, name: word } };
      case "codec":
        return { mediaInfo: { audioCodec: word } };
      case "profile":
        return { items: [], cutoff: 1, name: word };
      case "profileGroup":
        return { id: 1001, allowed: true, items: [], name: word };
      case "indexerFlagName":
        return { id: 1, name: word, nameLower: word.toLowerCase() };
      case "albumTypeName":
        return { albumType: { id: 0, name: word } };
      case "releaseStatusName":
        return { releaseStatus: { id: 0, name: word } };
      case "delayProtocolName":
        return { name: word, delay: 0, allowed: true };
      case "implementation":
        return { implementation: word };
      case "apiVersion":
        return { metadata: { apiVersion: word } };
      default:
        return undefined;
    }
  };

  /** Every word listed for Lidarr and for no other application, by list. */
  const lidarrOnlyWords = Object.entries(listedVocabularies).flatMap(([list, groups]) => {
    const others = new Set(
      groups
        .filter(([applications]) => applications.some((application) => application !== "lidarr"))
        .flatMap(([, words]) => words),
    );
    return [
      ...new Set(
        groups
          .filter(([applications]) => applications.includes("lidarr"))
          .flatMap(([, words]) => words)
          .filter((word) => !others.has(word)),
      ),
    ].map((word) => ({ list, word }));
  });

  it("knows where a word of every list that holds one sits", () => {
    const unplaced = [
      ...new Set(
        lidarrOnlyWords
          .filter(({ list, word }) => placementOf(list, word) === undefined)
          .map(({ list }) => list),
      ),
    ];
    expect(unplaced).toEqual([]);
    // The lists the change adds for Lidarr alone are all among them.
    for (const list of [
      "enum monitor",
      "enum monitorNewItems",
      "enum defaultMonitorOption",
      "enum defaultNewItemMonitorOption",
      "enum priority",
      "enum addType",
      "enum hidden",
      "enum albumType",
      "enum secondaryTypes",
      "enum status",
      "enum trackedDownloadState",
      "enum eventType",
      "enum protocol",
      "albumTypeName",
      "releaseStatusName",
      "delayProtocolName",
      "indexerFlagName",
      "quality",
      "profile",
      "profileGroup",
      "codec",
      "healthCheck",
      "command",
      "sortKey",
      "application",
      "implementation",
      "descriptor name",
    ]) {
      expect(
        lidarrOnlyWords.some((entry) => entry.list === list),
        list,
      ).toBe(true);
    }
  });

  for (const { list, word } of lidarrOnlyWords) {
    it(`keeps ${list} ${JSON.stringify(word)} for Lidarr alone`, () => {
      const record = placementOf(list, word) ?? {};
      const body = [record];
      expect(() =>
        validateSanitizedValue(body, "body", undefined, { application: "lidarr" }),
      ).not.toThrow();
      expect(sanitizeAs("lidarr", body)).toEqual(body);
      for (const application of ["sonarr", "radarr", "prowlarr"]) {
        expect(
          () => validateSanitizedValue(body, "body", undefined, { application }),
          application,
        ).toThrow(/is not allowed|is not neutralized/u);
        const written = sanitizeAs(application, body);
        // Gone from every value it held; a key may share its spelling.
        expect(JSON.stringify(written), application).not.toContain(`:${JSON.stringify(word)}`);
        expect(() =>
          validateSanitizedValue(written, "body", undefined, { application }),
        ).not.toThrow();
      }
    });
  }
});

describe("a key that is not a field's name, wherever a capture meets it", () => {
  const providerBody = () => [
    {
      id: 3,
      name: "Example Service 1",
      implementation: "Newznab",
      fields: [
        {
          order: 0,
          name: "additionalParameters",
          value: { "Private Track.mp3": "PrivateSecret", nested: { "Private/Path": [1] } },
        },
      ],
    },
  ];

  it("renames such a key inside a provider field's value, as everywhere else", () => {
    for (const application of fixtureApplications) {
      const written = sanitizeAs(application, providerBody());
      expect(JSON.stringify(written), application).not.toMatch(/private/iu);
      expect(written, application).toMatchObject([
        {
          fields: [
            { value: { exampleKey1: expect.any(String), exampleKey2: { exampleKey3: [0] } } },
          ],
        },
      ]);
      expect(() =>
        validateSanitizedValue(written, "body", undefined, { application }),
      ).not.toThrow();
    }
  });

  it("never repeats such a key, or a refused value, in a message", () => {
    const messageOf = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error("expected a refusal");
    };
    const refusals = [
      () => validateSanitizedValue(providerBody(), "body", undefined, { application: "sonarr" }),
      () =>
        validateSanitizedValue([{ "Private Track.mp3": 1 }], "body", undefined, {
          application: "lidarr",
        }),
      () =>
        validateSanitizedValue(
          [{ outer: { "Private Movie": { apiKey: "x" } } }],
          "body",
          undefined,
          { application: "radarr" },
        ),
      () =>
        validateSanitizedValue(
          [{ "Private Movie": { inner: "https://private.invalid/x" } }],
          "body",
          undefined,
          { application: "prowlarr" },
        ),
    ];
    for (const refusal of refusals) {
      const message = messageOf(refusal);
      expect(message).toMatch(/is not allowed|is not neutralized/u);
      expect(message).not.toMatch(/private/iu);
    }
    // A fixture's own checks name a body's version or application by place alone.
    const fixture = validFixture();
    (fixture.body as Record<string, unknown>).appName = "Private Server";
    const message = messageOf(() => validate(fixture));
    expect(message).toContain("Fixture body appName does not match metadata");
    expect(message).not.toContain("Private");
  });
});

describe("a manual-import row's number", () => {
  const relativePath = fixturePathFor("lidarr", "manualimport");

  async function recordedWith(row: Record<string, unknown>) {
    const fixture = JSON.parse(await readFile(path.join(fixtureRoot, relativePath), "utf8")) as {
      body: Record<string, unknown>[];
    };
    return { ...fixture, body: [row, ...fixture.body.slice(1)] };
  }

  it("is refused raw by its route, whatever fields sit beside it", async () => {
    // Neither the album release nor the context flag a scan row usually has.
    const bare = await recordedWith({ id: 1_829_018_327, path: "/media/example/example-1.flac" });
    expect(() => validate(bare, relativePath)).toThrow(
      "Identifying externalId:importRowId is not neutralized at fixture.body[0].id",
    );
    // Its stand-in passes, and a library id nested in the row is not one.
    const neutral = await recordedWith({ id: 900_001, artist: { id: 1_829_018_327 } });
    expect(() => validate(neutral, relativePath)).not.toThrow();
  });
});

describe("a catalog id written as digits", () => {
  // Each value collides with no stand-in of its own field; 100123 and
  // "100123" read as a TVDB id's stand-in, which a catalog id must not.
  const catalogFields = [
    "catalogNumber",
    "allMusicId",
    "barcode",
    "isrc",
    "amazonId",
    "discogsId",
    "tadbId",
  ];
  const digits: readonly (number | string)[] = [100_123, "100123", 83_080, "0602537360325"];

  const releaseWith = (key: string, value: unknown) => [
    { album: { releases: [{ foreignReleaseId: "", [key]: value }] } },
  ];

  const placements = [
    ...catalogFields.flatMap((key) => digits.map((value) => ({ key, value }))),
    ...digits.map((value) => ({ key: "isrcs", value: [value] as unknown })),
  ];

  for (const { key, value } of placements) {
    it(`refuses and replaces ${key} ${JSON.stringify(value)} inside a release`, () => {
      const body = releaseWith(key, value);
      const original = JSON.stringify(Array.isArray(value) ? value[0] : value);
      for (const application of fixtureApplications) {
        const label = `${application} ${JSON.stringify(body)}`;
        expect(
          () => validateSanitizedValue(body, "body", undefined, { application }),
          label,
        ).toThrow(/is not neutralized/u);
        const written = sanitizeAs(application, body) as Array<{
          album: { releases: Array<Record<string, unknown>> };
        }>;
        const replaced = written[0]?.album.releases[0]?.[key];
        expect(JSON.stringify(written), label).not.toContain(original.replaceAll('"', ""));
        // A stand-in of the same type: a number for a number, text for text.
        const kept = Array.isArray(replaced) ? replaced[0] : replaced;
        const given = Array.isArray(value) ? value[0] : value;
        expect(typeof kept, label).toBe(typeof given);
        expect(() =>
          validateSanitizedValue(written, "body", undefined, { application }),
        ).not.toThrow();
      }
    });
  }

  it("refuses digits, as a number or as text, where free text belongs", () => {
    for (const value of [100_123, "100123", "200001", 7]) {
      for (const application of fixtureApplications) {
        const body = releaseWith("disambiguation", value);
        expect(
          () => validateSanitizedValue(body, "body", undefined, { application }),
          `${application} ${JSON.stringify(value)}`,
        ).toThrow("Identifying text is not neutralized");
        const written = sanitizeAs(application, body);
        expect(JSON.stringify(written)).not.toContain(String(value));
        expect(() =>
          validateSanitizedValue(written, "body", undefined, { application }),
        ).not.toThrow();
      }
    }
  });
});

describe("a file's own tag block", () => {
  // What a file's tags may hold that no family names, in every shape: text,
  // digits as text, a date as text, a number, and the same one level down.
  const unnamed: ReadonlyArray<readonly [string, unknown]> = [
    ["comment", "A comment the file carries"],
    ["lyrics", "The words of the song"],
    ["someTagNoOneHasSeen", "Private Text"],
    ["comment", "123456789"],
    ["encoded", "2019-03-01"],
    ["playCount", 42],
    ["extra", { note: "123456", rating: 7 }],
    // A `quality` is the application's only at its exact place, with only
    // the members its model serializes.
    ["extra", { quality: { comment: "12345678" } }],
    ["extra", { quality: { quality: { id: 6, name: "FLAC" } } }],
  ];
  const tagged = (key: string, value: unknown) => [
    { audioTags: { [key]: value } },
    { trackFile: { audioTags: { title: "Example Title 1", [key]: value } } },
  ];
  const leavesOf = (value: unknown): unknown[] =>
    Array.isArray(value)
      ? value.flatMap(leavesOf)
      : typeof value === "object" && value !== null
        ? Object.values(value).flatMap(leavesOf)
        : [value];

  for (const [key, value] of unnamed) {
    it(`refuses and replaces ${key} ${JSON.stringify(value)} in a file's tags`, () => {
      for (const body of tagged(key, value)) {
        for (const application of fixtureApplications) {
          const label = `${application} ${JSON.stringify(body)}`;
          expect(
            () => validateSanitizedValue([body], "body", undefined, { application }),
            label,
          ).toThrow("Identifying text is not neutralized");
          const written = sanitizeAs(application, [body]);
          const text = JSON.stringify(written);
          for (const leaf of leavesOf(value)) {
            expect(text, label).not.toContain(JSON.stringify(leaf));
          }
          expect(() =>
            validateSanitizedValue(written, "body", undefined, { application }),
          ).not.toThrow();
        }
      }
    });
  }

  it("refuses and replaces a member a tag block's quality or media information does not have", () => {
    // Each beside members that are kept, with the one value that must go.
    const mixed: ReadonlyArray<readonly [Record<string, unknown>, unknown]> = [
      [{ quality: { quality: { id: 6, name: "FLAC" }, comment: "12345678" } }, "12345678"],
      [{ quality: { quality: { id: 6, name: "FLAC" }, encodedBy: 1234 } }, 1234],
      [{ quality: { quality: { id: 6, name: "FLAC", note: "Private Text" } } }, "Private Text"],
      [{ quality: { revision: { version: 1, note: 77 } } }, 77],
      [{ mediaInfo: { audioBitrate: 900, encoderSettings: "-V0 --private" } }, "-V0 --private"],
    ];
    for (const [tags, removed] of mixed) {
      for (const application of fixtureApplications) {
        const body = [{ audioTags: tags }];
        const label = `${application} ${JSON.stringify(body)}`;
        expect(
          () => validateSanitizedValue(body, "body", undefined, { application }),
          label,
        ).toThrow("Identifying text is not neutralized");
        const written = sanitizeAs(application, body);
        expect(JSON.stringify(written), label).not.toContain(JSON.stringify(removed));
        expect(() =>
          validateSanitizedValue(written, "body", undefined, { application }),
        ).not.toThrow();
      }
    }
  });

  it("never takes a key holding dots for a path of a tag block's members", () => {
    // Each dotted key spells one of the members a tag block judges as
    // anywhere else; as one key, it is neither that member nor a field's name.
    const spelled: ReadonlyArray<readonly [string, unknown]> = [
      ["discNumber.x", 12_345],
      ["mediaInfo.audioBitrate", 98_765],
      ["mediaInfo.audioChannels", 54_321],
      ["mediaInfo.audioBits", 24_680],
      ["mediaInfo.audioSampleRate", 13_579],
      ["quality.quality.id", 11_223],
      ["quality.quality.name", "Private Name"],
      ["quality.revision.version", 44_556],
      ["quality.revision.real", 77_889],
    ];
    for (const [key, value] of spelled) {
      for (const tags of [
        { [key]: value },
        { mediaInfo: { [key]: value } },
        { quality: { [key]: value } },
        { extra: { inner: { [key]: value } } },
      ]) {
        for (const application of fixtureApplications) {
          const body = [{ audioTags: tags }];
          const label = `${application} ${JSON.stringify(body)}`;
          expect(
            () => validateSanitizedValue(body, "body", undefined, { application }),
            label,
          ).toThrow("is not allowed");
          const written = sanitizeAs(application, body);
          const text = JSON.stringify(written);
          expect(text, label).not.toContain(key);
          expect(text, label).not.toContain(JSON.stringify(value));
          expect(text, label).toContain("exampleKey1");
          expect(() =>
            validateSanitizedValue(written, "body", undefined, { application }),
          ).not.toThrow();
        }
      }
    }
  });

  it("keeps what a tag block counts or measures, and its quality, as structure", () => {
    const body = [
      {
        audioTags: {
          discNumber: 1,
          discCount: 2,
          trackNumbers: [3, 4],
          quality: { quality: { id: 6, name: "FLAC" }, revision: { version: 1, real: 0 } },
          mediaInfo: {
            audioBitrate: 900,
            audioChannels: 2,
            audioBits: 16,
            audioSampleRate: 44_100,
          },
        },
      },
    ];
    expect(() =>
      validateSanitizedValue(body, "body", undefined, { application: "lidarr" }),
    ).not.toThrow();
    expect(sanitizeAs("lidarr", body)).toEqual(body);
  });
});

describe("keys an operator or a file chose, inside an object shaped by the application", () => {
  const withValue = (value: unknown) => [
    {
      id: 3,
      name: "Example Service 1",
      implementation: "Newznab",
      fields: [{ order: 0, name: "additionalParameters", value }],
    },
  ];

  it("renames every key a provider field's value holds, however it is spelled", () => {
    for (const application of fixtureApplications) {
      const body = withValue({ PrivateTrack: "PrivateValue", nested: { privateKey2: 5 } });
      expect(
        () => validateSanitizedValue(body, "body", undefined, { application }),
        application,
      ).toThrow("Key that is not a stand-in is not allowed");
      const written = sanitizeAs(application, body);
      expect(JSON.stringify(written), application).not.toMatch(/private/iu);
      expect(written, application).toMatchObject([
        {
          fields: [
            {
              name: "additionalParameters",
              value: {
                exampleKey1: expect.stringMatching(/^example-value-\d+$/u),
                exampleKey2: { exampleKey3: 0 },
              },
            },
          ],
        },
      ]);
      expect(() =>
        validateSanitizedValue(written, "body", undefined, { application }),
      ).not.toThrow();
    }
  });

  it("zeroes every number an object in a provider field's value holds, and keeps its own", () => {
    for (const application of fixtureApplications) {
      const body = withValue({ catalogNumber: 123_456_789, nested: { x: 42 } });
      expect(
        () => validateSanitizedValue(body, "body", undefined, { application }),
        application,
      ).toThrow("is not allowed");
      const written = sanitizeAs(application, body);
      expect(written, application).toMatchObject([
        { fields: [{ value: { exampleKey1: 0, exampleKey2: { exampleKey3: 0 } } }] },
      ]);
      expect(() =>
        validateSanitizedValue(written, "body", undefined, { application }),
      ).not.toThrow();
      // Renamed by hand, a number or digits inside such an object still fail.
      for (const held of [{ exampleKey1: 123_456_789 }, { exampleKey1: "123456789" }]) {
        expect(
          () => validateSanitizedValue(withValue(held), "body", undefined, { application }),
          `${application} ${JSON.stringify(held)}`,
        ).toThrow("Identifying text is not neutralized");
      }
      // A setting's own number, or list of them, is its state and is kept.
      for (const own of [7, [5030, 5040]]) {
        const kept = withValue(own);
        expect(() =>
          validateSanitizedValue(kept, "body", undefined, { application }),
        ).not.toThrow();
        expect(sanitizeAs(application, kept)).toEqual(kept);
      }
    }
  });

  it("keeps a key-value entry's own two keys, and replaces what they hold", () => {
    for (const application of fixtureApplications) {
      const body = withValue([{ key: "X-Private-Header", value: "PrivateValue" }]);
      const written = sanitizeAs(application, body);
      expect(JSON.stringify(written), application).not.toMatch(/private/iu);
      expect(written, application).toMatchObject([
        {
          fields: [
            {
              value: [
                {
                  key: expect.stringMatching(/^example-value-\d+$/u),
                  value: expect.stringMatching(/^example-value-\d+$/u),
                },
              ],
            },
          ],
        },
      ]);
      expect(() =>
        validateSanitizedValue(written, "body", undefined, { application }),
      ).not.toThrow();
    }
  });

  it("judges a tag shaped like a provider field as a file's tag", () => {
    for (const application of fixtureApplications) {
      const body = [
        { audioTags: { extra: [{ name: "Comment", value: 123_456_789 }] } },
        { trackFile: { audioTags: { name: "Comment", value: 123_456_789 } } },
      ];
      expect(
        () => validateSanitizedValue(body, "body", undefined, { application }),
        application,
      ).toThrow("Identifying text is not neutralized");
      const written = sanitizeAs(application, body);
      const text = JSON.stringify(written);
      expect(text, application).not.toContain("123456789");
      expect(text, application).not.toContain("Comment");
      expect(() =>
        validateSanitizedValue(written, "body", undefined, { application }),
      ).not.toThrow();
    }
  });
});

describe("free text holds only the forms a capture writes for text", () => {
  // One stand-in of every other family, and whether it is a shape that is
  // structural wherever no field or tag names it.
  const otherForms: ReadonlyArray<readonly [string, boolean]> = [
    ["tt0001234", false],
    ["00000000-0000-4000-8000-000000000001", false],
    ["example-catalog-1", false],
    ["Example Title 1", false],
    ["example title 1", false],
    ["exampletitle1", false],
    ["example-title-1", false],
    ["Example Network 1", false],
    ["Example Studio 1", false],
    ["Example Certification 1", false],
    ["Example Service 1", false],
    ["example-download-1", false],
    ["example-trailer-1", false],
    ["/media/example/artwork-1", false],
    ["example query 1", false],
    ["example-guid-1", false],
    ["example-definition-1", false],
    ["example-indexer-url-1", false],
    ["EXAMPLEGRP1", false],
    ["Example message 1", false],
    ["Example Format 1", false],
    ["Example Profile 1", false],
    ["example-tag-1", false],
    ["Example Disk 1", false],
    ["Example Genre 1", false],
    ["Example Group 1", false],
    ["Example Language 1", false],
    ["und", false],
    ["A sanitized overview recorded only to fix the payload shape", false],
    ["30:00", true],
    ["100001", true],
    ["200001", true],
    ["700001", true],
    ["800001", true],
  ];

  for (const [form, shape] of otherForms) {
    it(`refuses and replaces ${JSON.stringify(form)} as free text and as a file's tag`, () => {
      const placements: Record<string, unknown>[] = [
        { foreignReleaseId: "", disambiguation: form },
        { audioTags: { comment: form } },
        { trackFile: { audioTags: { extra: { note: form } } } },
        ...(shape ? [] : [{ note: form }]),
      ];
      for (const record of placements) {
        for (const application of fixtureApplications) {
          const body = [record];
          const label = `${application} ${JSON.stringify(record)}`;
          expect(
            () => validateSanitizedValue(body, "body", undefined, { application }),
            label,
          ).toThrow("Identifying text is not neutralized");
          const written = sanitizeAs(application, body);
          expect(JSON.stringify(written), label).not.toContain(JSON.stringify(form));
          // Text's own stand-in, or a path's where the text read as a path.
          expect(JSON.stringify(written), label).toMatch(
            /Example text \d+|\/media\/example\/example-\d+/u,
          );
          expect(() =>
            validateSanitizedValue(written, "body", undefined, { application }),
          ).not.toThrow();
        }
      }
    });
  }

  it("still accepts the forms a capture writes for text", () => {
    for (const form of ["Example text 1", "example-value-2", "/media/example/example-3"]) {
      for (const application of fixtureApplications) {
        for (const record of [
          { foreignReleaseId: "", disambiguation: form },
          { audioTags: { comment: form } },
          { note: form },
        ]) {
          expect(() =>
            validateSanitizedValue([record], "body", undefined, { application }),
          ).not.toThrow();
        }
      }
    }
  });
});

describe("an object a fact holds", () => {
  it("is the fact's, never a provider field's value", () => {
    for (const application of fixtureApplications) {
      const body = [{ ratings: { name: "Private rating", value: { votes: 123 } } }];
      const written = sanitizeAs(application, body);
      expect(written, application).toEqual([{ ratings: { name: "", value: { votes: 0 } } }]);
      expect(() =>
        validateSanitizedValue(written, "body", undefined, { application }),
      ).not.toThrow();
      expect(() => validateSanitizedValue(body, "body", undefined, { application })).toThrow(
        "Identifying ratings is not neutralized",
      );
    }
  });
});

describe("an open-ended field a music source, a file, or an operator fills", () => {
  const placements: ReadonlyArray<readonly [string, (value: string) => Record<string, unknown>]> = [
    ["artistType", (value) => ({ foreignArtistId: "", artistType: value })],
    ["aliases", (value) => ({ aliases: [value] })],
    ...["subGroup", "commentUrl", "downloadUrl", "infoUrl", "magnetUrl", "nzbInfoUrl"].map(
      (key) => [key, (value: string) => ({ [key]: value })] as const,
    ),
    ...["exception", "oldValue", "newValue", "infoHash", "sourcePath", "destinationPath"].map(
      (key) => [key, (value: string) => ({ [key]: value })] as const,
    ),
    ...["audioBitRate", "audioBits", "audioSampleRate"].map(
      (key) =>
        [key, (value: string) => ({ mediaInfo: { audioCodec: "FLAC", [key]: value } })] as const,
    ),
    ["image extension", (value) => ({ coverType: "poster", extension: value })],
    ["release profile required", (value) => ({ indexerId: 0, enabled: true, required: [value] })],
    ["release profile ignored", (value) => ({ indexerId: 0, enabled: true, ignored: [value] })],
    ["manual import name", (value) => ({ albumReleaseId: 0, name: value })],
    ["root folder name", (value) => ({ defaultQualityProfileId: 0, name: value })],
    ["delay profile name", (value) => ({ bypassIfHighestQuality: false, name: value })],
    // A type or a status a source writes is one of its words, or text.
    ["albumType", (value) => ({ albumType: value })],
    ["secondaryTypes", (value) => ({ secondaryTypes: [value] })],
    ["release status", (value) => ({ foreignReleaseId: "", status: value })],
  ];

  for (const [name, place] of placements) {
    it(`refuses and replaces ${name} whatever shape it takes`, () => {
      for (const value of ["123456", "2019-03-01", "Wordy Private"]) {
        for (const application of fixtureApplications) {
          const body = [place(value)];
          const label = `${application} ${JSON.stringify(body)}`;
          expect(
            () => validateSanitizedValue(body, "body", undefined, { application }),
            label,
          ).toThrow(/is not neutralized|is not allowed/u);
          const written = sanitizeAs(application, body);
          expect(JSON.stringify(written), label).not.toContain(JSON.stringify(value));
          expect(() =>
            validateSanitizedValue(written, "body", undefined, { application }),
          ).not.toThrow();
        }
      }
    });
  }

  it("keeps a listed album type, secondary type, and release status for Lidarr", () => {
    const body = [
      { albumType: "Album", secondaryTypes: ["Live"] },
      { foreignReleaseId: "", status: "Official" },
    ];
    expect(() =>
      validateSanitizedValue(body, "body", undefined, { application: "lidarr" }),
    ).not.toThrow();
    expect(sanitizeAs("lidarr", body)).toEqual(body);
  });
});

describe("a music file's audio, as its tags hold it and as Lidarr formats it", () => {
  it("keeps the measures a tag block holds, and replaces the formatted text", () => {
    const tags = {
      audioTags: {
        mediaInfo: {
          audioCodec: "FLAC",
          audioBitrate: 900,
          audioBits: 16,
          audioSampleRate: 44_100,
          audioChannels: 2,
        },
      },
    };
    const formatted = {
      trackFile: {
        mediaInfo: {
          audioCodec: "FLAC",
          audioChannels: 2,
          audioBitRate: "320 kbps",
          audioBits: "16bit",
          audioSampleRate: "44.1kHz",
        },
      },
    };
    const [writtenTags, writtenFormatted] = sanitizeAs("lidarr", [tags, formatted]) as [
      typeof tags,
      typeof formatted,
    ];
    // Every measure a file's media information holds is kept as it was. The
    // codec name is no member of the model a tag block holds
    // (`MediaInfoModel` writes `audioFormat`), so it fails closed there.
    expect(writtenTags.audioTags.mediaInfo).toEqual({
      audioCodec: expect.stringMatching(/^Example text \d+$/u),
      audioBitrate: 900,
      audioBits: 16,
      audioSampleRate: 44_100,
      audioChannels: 2,
    });
    expect(writtenFormatted.trackFile.mediaInfo).toEqual({
      audioCodec: "FLAC",
      audioChannels: 2,
      audioBitRate: expect.stringMatching(/^Example text \d+$/u),
      audioBits: expect.stringMatching(/^Example text \d+$/u),
      audioSampleRate: expect.stringMatching(/^Example text \d+$/u),
    });
    expect(() =>
      validateSanitizedValue([writtenTags, writtenFormatted], "body", undefined, {
        application: "lidarr",
      }),
    ).not.toThrow();
    // The measures alone, beside the members the model has, round-trip unchanged.
    const measures = [
      {
        audioTags: {
          mediaInfo: {
            audioBitrate: 900,
            audioBits: 16,
            audioSampleRate: 44_100,
            audioChannels: 2,
          },
        },
      },
    ];
    expect(() =>
      validateSanitizedValue(measures, "body", undefined, { application: "lidarr" }),
    ).not.toThrow();
    expect(sanitizeAs("lidarr", measures)).toEqual(measures);
  });
});
