import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { describeApplication } from "../src/applications.js";
import type { FetchLike } from "../src/http/client.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import type {
  PublishedReleaseCandidate,
  ReleaseSearchResult,
  SearchStartResultData,
} from "../src/tools/schemas/acquisition-results.js";
import type { LibraryViewResult } from "../src/tools/schemas/library-results.js";
import {
  type FixtureInstance,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { fixtureBody } from "./support/library.js";
import {
  createTestToolContext,
  jsonResponse,
  lidarrEnvironment,
  loadStatusFixtures,
} from "./support/tool-context.js";

/**
 * Lidarr's interactive search, grab, and automatic searches through the `arr`
 * tools.
 *
 * The happy paths run against the loopback stand-in instance, which answers
 * from the recorded Lidarr 3.1.6.5079 fixtures — the `release` body recorded
 * from an artist search among them — and records every write it accepts. The
 * edge cases a recorded instance cannot hold run against a fetch stub over the
 * same recorded records.
 */

const library = findToolDefinition("arr_library_query") as ToolDefinition;
const releaseSearch = findToolDefinition("arr_release_search") as ToolDefinition;
const releaseGrab = findToolDefinition("arr_release_grab") as ToolDefinition;
const searchStart = findToolDefinition("arr_search_start") as ToolDefinition;

const started: FixtureInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

async function lidarrContext(): Promise<{ context: ToolContext; lidarr: FixtureInstance }> {
  const lidarr = await startFixtureInstance("lidarr");
  started.push(lidarr);
  return { context: createTestToolContext({ environment: instanceEnvironment([lidarr]) }), lidarr };
}

async function call(
  definition: ToolDefinition,
  context: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

function onlyOutcome(result: ToolResult<unknown>) {
  const [outcome, ...rest] = result.applications;
  if (outcome === undefined || rest.length > 0) {
    throw new Error("Expected exactly one outcome");
  }
  return outcome;
}

function okData<TData>(result: ToolResult<unknown>): TData {
  const outcome = onlyOutcome(result);
  if (outcome.status !== "ok") {
    throw new Error(`lidarr did not succeed: ${outcome.error?.code ?? "unknown"}`);
  }
  return outcome.data as TData;
}

/** The artist and album references a library query mints for the recorded records. */
async function references(context: ToolContext) {
  const artists = okData<LibraryViewResult>(
    await call(library, context, { view: "artists", applications: ["lidarr"] }),
  );
  const artist =
    artists.view === "artists" ? artists.items.find((item) => item.id === "17") : undefined;
  if (artist === undefined) {
    throw new Error("Expected the recorded artist");
  }
  const albums = okData<LibraryViewResult>(
    await call(library, context, {
      view: "albums",
      artist: artist.reference,
      applications: ["lidarr"],
    }),
  );
  const items = albums.view === "albums" ? albums.items : [];
  const album = items.find((item) => item.id === "64");
  const other = items.find((item) => item.id === "65");
  if (album === undefined || other === undefined) {
    throw new Error("Expected the recorded albums");
  }
  return { artist: artist.reference, album: album.reference, other: other.reference };
}

function lidarrReleases(data: ReleaseSearchResult) {
  return data.releases.filter(
    (release): release is Extract<PublishedReleaseCandidate, { application: "lidarr" }> =>
      release.application === "lidarr",
  );
}

/** The writes an instance accepted, without the reads around them. */
function writesOf(lidarr: FixtureInstance) {
  return { grabs: lidarr.grabs, commands: lidarr.commands };
}

describe("arr_release_search for Lidarr", () => {
  it("searches an artist by its reference and normalizes every recorded release", async () => {
    const { context, lidarr } = await lidarrContext();
    const { artist } = await references(context);
    const before = lidarr.searches.length;

    const data = okData<ReleaseSearchResult>(
      await call(releaseSearch, context, { target: "lidarr_artist", artist, pageSize: 100 }),
    );

    // One read, naming the artist: never the bare route, which is an RSS fetch.
    const sent = lidarr.searches.slice(before).filter((search) => search.route !== "system/status");
    expect(sent.map((search) => [search.route, [...search.query]])).toEqual([
      ["release", [["artistId", "17"]]],
    ]);

    expect(data.target).toBe("lidarr_artist");
    const releases = lidarrReleases(data);
    expect(releases).toHaveLength(100);
    for (const release of releases) {
      expect(release.reference).toMatch(/^rel_/u);
      expect(release.lidarr.searched).toBe("artist");
      expect(release.lidarr.discography).toBe(false);
      expect(release.decision?.approved).toBe(false);
    }
    const [first] = releases;
    expect(first).toMatchObject({
      title: "Example Title 1",
      indexer: { id: 4, name: "Example Service 1" },
      releaseGroup: "EXAMPLEGRP1",
      quality: { name: "FLAC", proper: false, repack: false },
      lidarr: { artistName: "Example Title 2", albumTitle: "Example Title 3" },
    });
    // Lidarr reports its rejections as bare sentences, so their type is unknown.
    expect(first?.decision?.rejections).toEqual([
      { reason: "Example message 1", type: "unknown" },
      { reason: "Example message 2", type: "unknown" },
    ]);
    // A built-in protocol class is mapped; the plug-in protocol the recorded
    // instance also offered is unknown rather than echoed or refused.
    const protocols = new Set(releases.map((release) => release.protocol));
    expect(protocols).toEqual(new Set(["usenet", "unknown"]));
    expect(JSON.stringify(data)).not.toMatch(/example-guid|DownloadProtocol|downloadUrl/u);
  });

  it("searches one album by its reference and nothing broader", async () => {
    const { context, lidarr } = await lidarrContext();
    const { album } = await references(context);
    const before = lidarr.searches.length;

    const data = okData<ReleaseSearchResult>(
      await call(releaseSearch, context, { target: "lidarr_album", album }),
    );

    const sent = lidarr.searches.slice(before).filter((search) => search.route !== "system/status");
    expect(sent.map((search) => [search.route, [...search.query]])).toEqual([
      ["release", [["albumId", "64"]]],
    ]);
    expect(lidarrReleases(data).every((release) => release.lidarr.searched === "album")).toBe(true);
  });

  it("refuses an album reference where an artist is required, before any search", async () => {
    const { context, lidarr } = await lidarrContext();
    const { album } = await references(context);
    const before = lidarr.searches.length;

    const outcome = onlyOutcome(
      await call(releaseSearch, context, { target: "lidarr_artist", artist: album }),
    );
    expect(outcome.error?.code).toBe("invalid_input");
    expect(lidarr.searches.slice(before).map((search) => search.route)).not.toContain("release");
  });

  it("names indexer flags through the instance's own table only when they are asked for", async () => {
    const { context, lidarr } = await lidarrContext();
    const { artist } = await references(context);
    const before = lidarr.searches.length;

    // The recorded releases set no flag, so a full search has nothing to name
    // and reads no table.
    await call(releaseSearch, context, { target: "lidarr_artist", artist, detail: "full" });
    expect(lidarr.searches.slice(before).map((search) => search.route)).not.toContain(
      "indexerflag",
    );
  });
});

describe("Lidarr releases no recorded instance holds", () => {
  // The recorded search returned no discography and no flagged release, so both
  // are inline rows shaped like the recorded ones.
  let recorded: Record<string, unknown>;
  let flags: unknown;
  let statuses: Awaited<ReturnType<typeof loadStatusFixtures>>;

  beforeAll(async () => {
    const releases = await fixtureBody<readonly Record<string, unknown>[]>("lidarr", "release");
    const usenet = releases.find((release) => release.protocol === "UsenetDownloadProtocol");
    if (usenet === undefined) {
      throw new Error("Expected a recorded usenet release");
    }
    recorded = usenet;
    flags = await fixtureBody("lidarr", "indexerflag");
    statuses = await loadStatusFixtures();
  });

  function stubbed(body: unknown): {
    context: ToolContext;
    routes: string[];
    state: WorkflowState;
  } {
    const routes: string[] = [];
    const state = createWorkflowState();
    const prefix = `${describeApplication("lidarr").apiBasePath}/`;
    const fetch: FetchLike = (input) => {
      const url = new URL(input);
      const route = url.pathname.slice(url.pathname.indexOf(prefix) + prefix.length);
      routes.push(route);
      if (route === "system/status") {
        return Promise.resolve(jsonResponse(statuses.get("lidarr")?.body));
      }
      if (route === "indexerflag") {
        return Promise.resolve(jsonResponse(flags));
      }
      if (route === "release") {
        return Promise.resolve(jsonResponse(body));
      }
      return Promise.resolve(jsonResponse({ id: 64, monitored: true }));
    };
    return {
      context: createTestToolContext({ environment: lidarrEnvironment, fetch, state }),
      routes,
      state,
    };
  }

  function albumReference(state: WorkflowState): string {
    return state.references.mint({
      kind: "media",
      applications: ["lidarr"],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "64", fingerprint: "test-fingerprint", detail: { kind: "album" } },
      }),
    }).reference;
  }

  it("marks a discography and names a set flag's bits through the instance's table", async () => {
    const { context, routes, state } = stubbed([
      { ...recorded, discography: true, indexerFlags: 9, protocol: "TorrentDownloadProtocol" },
    ]);

    const data = okData<ReleaseSearchResult>(
      await call(releaseSearch, context, {
        target: "lidarr_album",
        album: albumReference(state),
        detail: "full",
      }),
    );
    const [release] = lidarrReleases(data);
    expect(release?.lidarr.discography).toBe(true);
    expect(release?.protocol).toBe("torrent");
    // Bits 1 and 8, by the names the instance's own table gives them.
    expect(release?.detail?.indexerFlags).toEqual(["Freeleech", "Internal"]);
    expect(routes.filter((route) => route === "indexerflag")).toHaveLength(1);
  });

  it("leaves a set flag unnamed, and reads no table, at summary detail", async () => {
    const { context, routes, state } = stubbed([{ ...recorded, indexerFlags: 9 }]);

    const data = okData<ReleaseSearchResult>(
      await call(releaseSearch, context, { target: "lidarr_album", album: albumReference(state) }),
    );
    expect(lidarrReleases(data)[0]?.detail).toBeUndefined();
    expect(routes).not.toContain("indexerflag");
  });

  it("scrubs a planted secret out of the names it parsed and the rejections it wrote", async () => {
    const secret = "canary-lidarr-passkey-41c0";
    const { context, state } = stubbed([
      {
        ...recorded,
        artistName: `https://tracker.example.invalid/?passkey=${secret}`,
        rejections: [`Rejected at /media/private/${secret}/file.flac`],
      },
    ]);

    const result = await call(releaseSearch, context, {
      target: "lidarr_album",
      album: albumReference(state),
    });
    expect(onlyOutcome(result).status).toBe("ok");
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe("arr_release_grab for Lidarr", () => {
  it("plans without sending, then grabs by the cache identity alone", async () => {
    const { context, lidarr } = await lidarrContext();
    const { artist } = await references(context);
    const data = okData<ReleaseSearchResult>(
      await call(releaseSearch, context, { target: "lidarr_artist", artist }),
    );
    const [first, second] = lidarrReleases(data);

    const planned = await call(releaseGrab, context, {
      mode: "plan",
      releases: [first?.reference],
    });
    expect(onlyOutcome(planned).status).toBe("ok");
    expect(lidarr.grabs).toEqual([]);

    const applied = await call(releaseGrab, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(lidarr.grabs).toEqual([{ route: "release", guid: "example-guid-1", indexerId: 4 }]);

    // A direct apply of a second release, repeated, sends it once.
    const args = { mode: "apply", releases: [second?.reference] };
    await call(releaseGrab, context, args);
    const repeated = await call(releaseGrab, context, args);
    expect(onlyOutcome(repeated).warnings.join(" ")).toContain("already settled as succeeded");
    expect(lidarr.grabs).toHaveLength(2);
  });

  it("reports each release's own outcome when the cache no longer holds one", async () => {
    const lidarr = await startFixtureInstance("lidarr", { staleGrabs: ["example-guid-2"] });
    started.push(lidarr);
    const context = createTestToolContext({ environment: instanceEnvironment([lidarr]) });
    const { artist } = await references(context);
    const data = okData<ReleaseSearchResult>(
      await call(releaseSearch, context, { target: "lidarr_artist", artist }),
    );
    const [first, second] = lidarrReleases(data);

    const applied = await call(releaseGrab, context, {
      mode: "apply",
      releases: [first?.reference, second?.reference],
    });
    const outcome = onlyOutcome(applied);
    expect(outcome.items?.map((item) => item.status)).toEqual(["ok", "error"]);
    expect(outcome.items?.[1]?.error?.code).toBe("stale_reference");
    expect(outcome.data).toMatchObject({ stage: "applied", requested: 2, accepted: 1 });
  });
});

describe("arr_search_start for Lidarr", () => {
  it("searches the named albums whatever their monitoring, and says so before sending", async () => {
    const { context, lidarr } = await lidarrContext();
    const { album, other } = await references(context);

    const planned = await call(searchStart, context, {
      target: "lidarr_album",
      mode: "plan",
      albums: [album, other],
    });
    expect(okData<SearchStartResultData>(planned)).toEqual({
      stage: "planned",
      target: "lidarr_album",
      application: "lidarr",
      command: "AlbumSearch",
      media: [album, other],
    });
    expect(planned.mutation?.requestedEffects[0]?.summary).toContain(
      "2 selected album(s), whether or not each is monitored",
    );
    expect(writesOf(lidarr).commands).toEqual([]);
    // The precondition read each named album.
    expect(lidarr.requests).toEqual(expect.arrayContaining(["album/64", "album/65"]));

    const applied = await call(searchStart, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    const data = okData<SearchStartResultData>(applied);
    expect(data.stage).toBe("started");
    expect(lidarr.commands).toEqual([
      { name: "AlbumSearch", body: { name: "AlbumSearch", albumIds: [64, 65] } },
    ]);
  });

  it("searches an artist's monitored albums only, and says so", async () => {
    const { context, lidarr } = await lidarrContext();
    const { artist } = await references(context);

    const applied = await call(searchStart, context, {
      target: "lidarr_artist",
      mode: "apply",
      artist,
    });
    expect(okData<SearchStartResultData>(applied).stage).toBe("started");
    expect(applied.mutation?.requestedEffects[0]?.summary).toContain(
      "the selected artist's monitored albums only",
    );
    expect(lidarr.commands).toEqual([
      { name: "ArtistSearch", body: { name: "ArtistSearch", artistId: 17 } },
    ]);
  });

  it("sends a wanted-list search with no filter, since Lidarr's covers monitored albums only", async () => {
    const { context, lidarr } = await lidarrContext();

    for (const [target, name] of [
      ["missing", "MissingAlbumSearch"],
      ["cutoff_unmet", "CutoffUnmetAlbumSearch"],
    ] as const) {
      const applied = await call(searchStart, context, {
        target,
        mode: "apply",
        application: "lidarr",
        monitoredOnly: true,
      });
      expect(okData<SearchStartResultData>(applied).stage).toBe("started");
      expect(applied.mutation?.requestedEffects[0]?.summary).toContain(
        "every monitored wanted item",
      );
      expect(lidarr.commands.at(-1)).toEqual({ name, body: { name } });
    }
  });

  it("refuses a wanted-list search past the monitored set, before any request", async () => {
    const { context, lidarr } = await lidarrContext();

    for (const [index, target] of (["missing", "cutoff_unmet"] as const).entries()) {
      for (const mode of ["plan", "apply"] as const) {
        const before = lidarr.requests.length;
        const result = await call(searchStart, context, {
          target,
          mode,
          application: "lidarr",
          monitoredOnly: false,
        });
        expect(onlyOutcome(result).error).toMatchObject({
          code: "invalid_input",
          recoverable: true,
          remediation: "Set monitoredOnly to true; the search then covers monitored media only.",
        });
        expect(onlyOutcome(result).error?.message).toContain("monitored media only");
        expect(lidarr.requests.slice(before).filter((route) => route !== "system/status")).toEqual(
          [],
        );
      }
      expect(lidarr.commands).toHaveLength(index);

      const advised = await call(searchStart, context, {
        target,
        mode: "apply",
        application: "lidarr",
        monitoredOnly: true,
      });
      expect(okData<SearchStartResultData>(advised).stage).toBe("started");
      expect(lidarr.commands).toHaveLength(index + 1);
    }
  });

  it("fails a recorded plan as stale once a searched album's monitoring changes", async () => {
    const statuses = await loadStatusFixtures();
    const state = createWorkflowState();
    let monitored = true;
    const posted: unknown[] = [];
    const prefix = `${describeApplication("lidarr").apiBasePath}/`;
    const fetch: FetchLike = (input, init) => {
      const url = new URL(input);
      const route = url.pathname.slice(url.pathname.indexOf(prefix) + prefix.length);
      if (route === "system/status") {
        return Promise.resolve(jsonResponse(statuses.get("lidarr")?.body));
      }
      if (init.method === "POST") {
        posted.push(route);
        return Promise.resolve(jsonResponse({ id: 1, status: "queued" }, 201));
      }
      return Promise.resolve(jsonResponse({ id: 64, monitored }));
    };
    const context = createTestToolContext({ environment: lidarrEnvironment, fetch, state });
    const album = state.references.mint({
      kind: "media",
      applications: ["lidarr"],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "64", fingerprint: "test-fingerprint", detail: { kind: "album" } },
      }),
    }).reference;

    const planned = await call(searchStart, context, {
      target: "lidarr_album",
      mode: "plan",
      albums: [album],
    });
    monitored = false;
    const applied = await call(searchStart, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(posted).toEqual([]);
  });
});
