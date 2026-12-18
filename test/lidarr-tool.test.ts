import { afterEach, describe, expect, it } from "vitest";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import type { ActivityViewResult } from "../src/tools/schemas/activity-results.js";
import type { LibraryViewResult } from "../src/tools/schemas/library-results.js";
import {
  type FixtureInstance,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { createTestToolContext } from "./support/tool-context.js";

/**
 * The `arr` tools over a running Lidarr: references minted for its records,
 * and the filters a caller supplies as references, end to end through the
 * published schemas.
 */

const library = findToolDefinition("arr_library_query") as ToolDefinition;
const activity = findToolDefinition("arr_activity_query") as ToolDefinition;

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
  const parsed = definition.inputSchema.safeParse({ ...args, applications: ["lidarr"] });
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

/** The reads a call sent, without the capability probe every call makes first. */
function reads(lidarr: FixtureInstance, from = 0) {
  return lidarr.searches.slice(from).filter((search) => search.route !== "system/status");
}

function onlyOutcome(result: ToolResult<unknown>) {
  const [outcome, ...rest] = result.applications;
  if (outcome === undefined || rest.length > 0) {
    throw new Error("Expected exactly one outcome");
  }
  return outcome;
}

function libraryData(result: ToolResult<unknown>): LibraryViewResult {
  const outcome = onlyOutcome(result);
  if (outcome.status !== "ok") {
    throw new Error(`lidarr did not succeed: ${outcome.error?.code ?? "unknown"}`);
  }
  return outcome.data as LibraryViewResult;
}

function activityData(result: ToolResult<unknown>): ActivityViewResult {
  const outcome = onlyOutcome(result);
  if (outcome.status !== "ok") {
    throw new Error(`lidarr did not succeed: ${outcome.error?.code ?? "unknown"}`);
  }
  return outcome.data as ActivityViewResult;
}

async function references(context: ToolContext) {
  const artists = libraryData(await call(library, context, { view: "artists" }));
  const artist =
    artists.view === "artists" ? artists.items.find((item) => item.id === "17") : undefined;
  if (artist === undefined) {
    throw new Error("Expected the recorded artist");
  }
  const albums = libraryData(
    await call(library, context, { view: "albums", artist: artist.reference }),
  );
  const album =
    albums.view === "albums" ? albums.items.find((item) => item.id === "64") : undefined;
  if (album === undefined) {
    throw new Error("Expected the recorded album");
  }
  return { artist: artist.reference, album: album.reference };
}

describe("lidarr library references", () => {
  it("name each record by its library id and lead from an artist to its albums, tracks, and files", async () => {
    const { context, lidarr } = await lidarrContext();
    const { artist, album } = await references(context);

    const tracks = libraryData(await call(library, context, { view: "tracks", album }));
    expect(tracks.view === "tracks" ? tracks.items.map((track) => track.id) : []).toHaveLength(7);
    const files = libraryData(await call(library, context, { view: "track_files", artist }));
    if (files.view !== "track_files") {
      throw new Error("Expected track files");
    }
    expect(files.items[0]?.parent).toMatchObject({
      application: "lidarr",
      kind: "artist",
      id: "17",
    });

    const scoped = libraryData(
      await call(library, context, { view: "track_files", artist, album }),
    );
    expect(scoped.view === "track_files" ? scoped.items.length : 0).toBe(7);

    expect(
      reads(lidarr).map((search) => [
        search.route,
        [...search.query].map((pair) => pair.join("=")),
      ]),
    ).toEqual([
      ["artist", []],
      ["album", ["artistId=17"]],
      ["track", ["albumId=64"]],
      ["trackfile", ["artistId=17"]],
      ["trackfile", ["albumId=64"]],
    ]);
  });

  it("refuses an album reference where an artist is required", async () => {
    const { context } = await lidarrContext();
    const { album } = await references(context);
    const outcome = onlyOutcome(await call(library, context, { view: "albums", artist: album }));
    expect(outcome.error?.code).toBe("invalid_input");
  });
});

describe("lidarr activity filters", () => {
  it("narrows history to one album by its reference, and to artists by theirs", async () => {
    const { context, lidarr } = await lidarrContext();
    const { artist, album } = await references(context);
    const before = lidarr.searches.length;

    const byAlbum = activityData(
      await call(activity, context, { view: "history", media: [album] }),
    );
    expect(byAlbum.view).toBe("history");
    const byArtist = activityData(
      await call(activity, context, { view: "history", media: [artist] }),
    );
    expect(byArtist.view === "history" ? byArtist.items.length : 0).toBeGreaterThan(0);

    expect(
      reads(lidarr, before).map((search) => [
        search.route,
        search.query.get("albumId"),
        search.query.getAll("artistIds"),
      ]),
    ).toEqual([
      ["history", "64", []],
      ["history", null, ["17"]],
    ]);
  });

  it("refuses a blocklist filtered by media, which Lidarr does not offer", async () => {
    const { context, lidarr } = await lidarrContext();
    const { artist } = await references(context);
    const before = lidarr.searches.length;

    const outcome = onlyOutcome(
      await call(activity, context, { view: "blocklist", media: [artist] }),
    );
    expect(outcome.error?.code).toBe("unsupported_capability");
    expect(reads(lidarr, before)).toEqual([]);
  });

  it("publishes a queue row's artist and album as references", async () => {
    const { context } = await lidarrContext();
    const queue = activityData(await call(activity, context, { view: "queue" }));
    if (queue.view !== "queue") {
      throw new Error("Expected the queue");
    }
    const [row] = queue.items;
    expect(row?.media).toMatchObject({ application: "lidarr", kind: "artist", id: "7" });
    expect(row?.album).toMatchObject({ application: "lidarr", kind: "album", id: "32" });
    expect(row?.media?.reference).toMatch(/^med_/u);
    expect(row?.evidence.trackedState).toBe("import_failed");
  });
});
