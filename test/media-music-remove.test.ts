import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MediaDefaults } from "../src/config/environment.js";
import { UpstreamError } from "../src/http/errors.js";
import { folderTarget } from "../src/state/download-claims.js";
import { addingParents, withTitleWrite } from "../src/state/title-locks.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { addTitle } from "../src/tools/media/add.js";
import type { MediaContext } from "../src/tools/media/context.js";
import { mediaToolDefinitions } from "../src/tools/media/definitions.js";
import { reserveAlbumRemoval, sourceBarriers } from "../src/tools/media/downloads.js";
import { findTitles } from "../src/tools/media/find.js";
import { removeTitle } from "../src/tools/media/remove.js";
import type { RemoveResult } from "../src/tools/media/schemas.js";
import { readStatus } from "../src/tools/media/status.js";
import {
  type LidarrFailure,
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext, removeArtist } from "./support/media.js";

// Recorded artist 17 and its albums 63 and 64 in Lidarr 3.1.6.5079.
// The kinds are served internally until their public schemas are widened.
const album = "00000000-0000-4000-8000-000000000005";
const artist = "00000000-0000-4000-8000-000000000083";
const otherAlbum = "00000000-0000-4000-8000-000000000001";
let lidarr: LidarrInstance;
let context: MediaContext;
let state: WorkflowState;

beforeEach(async () => {
  lidarr = await startLidarrInstance();
  state = createWorkflowState();
  context = {
    ...createMediaContext(
      { fetch: globalThis.fetch },
      undefined,
      lidarrInstanceEnvironment(lidarr),
    ),
    titleLocks: state.titleLocks,
    claims: state.downloadClaims,
    defaults: {
      movie: {},
      series: {},
      artist: { qualityProfile: "Any" },
      album: { qualityProfile: "Any" },
    } as MediaDefaults,
  };
});

afterEach(async () => {
  await lidarr.close();
});

/** What a call is told that meets a change that may still be unfinished here or in the application. */
const stillRunning = (kind: "artists" | "albums") => ({
  code: "conflict",
  message: `the source of ${kind} reported a conflicting change`,
  recoverable: true,
  remediation:
    "An earlier change may not have finished. Retry later; if it persists, ask this server's operator to check it.",
});

const blockedChanges =
  "replacements, destructive queue deletions, all artist removals, removal of this album and removal of other albums with their files";

function writes() {
  return lidarr.requests.filter((request) => request.method !== "GET");
}

describe("artist removal", () => {
  const definition = mediaToolDefinitions.find((tool) => tool.name === "media_remove");
  it("never describes a background deletion as files kept or deleted", () => {
    const result = {
      kind: "artist",
      id: artist,
      outcome: "removed",
      warnings: ["Unconfirmed"],
      errors: [],
    };
    expect(definition?.summarize(result)).toContain("deletion unconfirmed");
  });

  it("requests file deletion once and distinguishes the retry", async () => {
    const remove = () => removeArtist(context, artist, true);
    const [first, second] = await Promise.all([remove(), remove()]);
    expect(first).toEqual({
      kind: "artist",
      id: artist,
      title: expect.any(String),
      outcome: "removed",
      errors: [],
      warnings: [expect.stringMatching(/requested.*background.*unconfirmed/u)],
    });
    expect(first.warnings[0]).toMatch(
      /Wait for folder deletion to finish before re-adding this artist or reusing the folder/u,
    );
    expect(first.warnings[0]).toContain("new files there could be deleted");
    expect(first.warnings[0]).not.toMatch(/lidarr/iu);
    expect(definition?.summarize(first)).toContain(first.warnings[0]);
    expect(definition?.summarize(second)).not.toContain("background");
    expect(second).toMatchObject({
      outcome: "not_in_library",
      files_deleted: false,
      warnings: [],
      errors: [],
    });
    expect(await remove()).toEqual(second);
    expect(writes()).toMatchObject([
      {
        method: "DELETE",
        route: "artist/17",
        query: { deleteFiles: "true", addImportListExclusion: "false" },
      },
    ]);
  });

  it.each([{}, { deleteFiles: false }])("keeps files with %j", async (options) => {
    const result = await removeTitle(context, { kind: "artist", id: artist, ...options });
    expect(result).toMatchObject({
      outcome: "removed",
      files_deleted: false,
      warnings: [],
      errors: [],
    });
    expect(writes()).toMatchObject([
      { route: "artist/17", query: { deleteFiles: "false", addImportListExclusion: "false" } },
    ]);
  });

  it("reconciles a lost delete answer without claiming the files are gone", async () => {
    lidarr.loseWriteAnswers(true);
    const result = await removeArtist(context, artist, true);
    expect(result.outcome).toBe("removed");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(
      /re-adding this artist.*reusing the folder.*new files there could be deleted/u,
    );
    expect(result).not.toHaveProperty("files_deleted");
  });

  it("refuses to delete a merged artist under the old id's claim", async () => {
    // An unobserved merge. The artist list carries only the current id,
    // while asking for its old id still resolves the same stored artist.
    const previous = "abcdefff-0000-4000-8000-000000000083";
    lidarr.answerRead("artist", (query) =>
      query.get("mbId") === previous
        ? lidarr.artists().filter((row) => row.id === 17)
        : lidarr.artists(),
    );
    const result = await removeArtist(context, previous, true);
    expect(result.errors).toEqual([
      {
        code: "conflict",
        message: "that artist may be in the library under another id",
        recoverable: true,
        remediation:
          "Find the title again and make sure it is the intended one. If it is in the library with another id, retry with that one. Otherwise ask this server's operator to check it.",
      },
    ]);
    expect(result.outcome).toBeUndefined();
    expect(
      lidarr.requests
        .filter((request) => request.route === "artist")
        .map((request) => request.query),
    ).toEqual([{}, { mbId: previous }]);
    expect(writes()).toEqual([]);

    lidarr.answerRead("artist/lookup", () => lidarr.artists().filter((row) => row.id === 17));
    const [found] = (await findTitles(context, { kind: "artist", text: "Example Artist" })).titles;
    expect(found).toMatchObject({ id: artist, in_library: true });
    expect((await removeArtist(context, String(found?.id), true)).outcome).toBe("removed");
  });

  it("names the operator for a lookup that still returns a merged artist's old id", async () => {
    const previous = "abcdefff-0000-4000-8000-000000000083";
    const current = lidarr.artists().filter((row) => row.id === 17);
    lidarr.answerRead("artist", (query) =>
      query.get("mbId") === previous ? current : lidarr.artists(),
    );
    lidarr.answerRead("artist/lookup", () =>
      current.map(({ id: _, ...row }) => ({ ...row, foreignArtistId: previous })),
    );
    const refused = {
      code: "conflict",
      message: "that artist may be in the library under another id",
      recoverable: true,
      remediation:
        "Find the title again and make sure it is the intended one. If it is in the library with another id, retry with that one. Otherwise ask this server's operator to check it.",
    };
    expect((await removeArtist(context, previous, true)).errors).toEqual([refused]);

    const [found] = (await findTitles(context, { kind: "artist", text: "Example Artist" })).titles;
    expect(found).toMatchObject({ id: previous, in_library: true });
    const before = lidarr.requests.length;
    expect((await removeArtist(context, String(found?.id), true)).errors).toEqual([refused]);
    expect(
      lidarr.requests.slice(before).filter(({ query }) => query.mbId === previous),
    ).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it("waits for an import still filing under the artist", async () => {
    const owner = "lidarr\u0000id:import";
    context.claims.tryClaim(owner);
    context.claims.tryClaimTargets(
      owner,
      ["lidarr\u0000album:63"],
      [folderTarget("lidarr", 17), sourceBarriers("lidarr", "import").shared],
    );
    expect((await removeArtist(context, artist, false)).errors).toEqual([stillRunning("artists")]);
    expect(writes()).toEqual([]);
    context.claims.release(owner);
    expect((await removeArtist(context, artist, false)).outcome).toBe("removed");
  });

  it("waits for an add still writing to the artist's folder", async () => {
    const path = lidarr.artists().find((row) => row.id === 17)?.path;
    const refused = await withTitleWrite(state.titleLocks, async (write) => {
      write.reserveAdd({ artistKey: "artist:another", path });
      return removeArtist(context, artist, true);
    });
    expect(refused.errors).toEqual([stillRunning("artists")]);
    expect(writes()).toEqual([]);
    expect((await removeArtist(context, artist, true)).outcome).toBe("removed");
  });

  it("does not confirm a lost deletion by exact absence alone when the id now resolves to a merged artist", async () => {
    lidarr.loseWriteAnswers(true);
    lidarr.answerRead("artist", (query) =>
      query.get("mbId") === artist
        ? lidarr.artists().filter((row) => row.id === 18)
        : lidarr.artists(),
    );
    const result = await removeArtist(context, artist, true);
    expect(result.outcome).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(writes()).toMatchObject([{ route: "artist/17" }]);
  });

  it.each(["unreadable", "present"])(
    "warns if a lost deletion leaves the record %s",
    async (after) => {
      const original = lidarr.artists().slice();
      lidarr.loseWriteAnswers(true);
      lidarr.onRequest(({ method }) => {
        if (method !== "DELETE") return;
        if (after === "present") {
          lidarr.answerRead("artist", () => original);
        } else {
          lidarr.fail({ method: "GET", route: "artist", status: 500, body: {} });
        }
      });
      const result = await removeArtist(context, artist, true);
      expect(result.errors).toHaveLength(1);
      expect(result.outcome).toBeUndefined();
      expect(result.files_deleted).toBeUndefined();
      expect(result.warnings[0]).toMatch(
        /may.*background.*Wait for folder deletion.*reusing the folder/u,
      );
      expect(context.claims.size).toBe(0);
    },
  );

  it("sends an unresolved timeout to the operator and warns about folder reuse", async () => {
    const client = context.registry.adapter("lidarr")?.client;
    if (!client) throw new Error("Expected the artist source");
    client.delete = async (path) => {
      throw new UpstreamError("timeout", { application: "lidarr", operation: path });
    };
    const result = await removeArtist(context, artist, true);
    expect(result.errors).toMatchObject([{ code: "timeout", recoverable: false }]);
    const advice =
      "File deletion may be running in the background. Wait for folder deletion to finish before " +
      "re-adding this artist or reusing the folder. Otherwise, new files there could be deleted. " +
      "Ask this server's operator to verify that the deletion completed and to check the library.";
    expect(result.errors[0]?.remediation).toBe(advice);
    expect(result.warnings[0]).toMatch(/re-adding this artist or reusing the folder/u);
    expect(definition?.summarize(result)).toContain(advice);
  });

  it("sends a record removal the metadata service's failure answered to the operator", async () => {
    lidarr.fail({
      method: "DELETE",
      route: "artist/17",
      status: 503,
      body: { message: "LidarrAPI down" },
    });
    expect((await removeArtist(context, artist, false)).errors).toEqual([
      {
        code: "metadata_unavailable",
        message: "the metadata source of artists is failing",
        ...unknownRemoval,
      },
    ]);
    expect(readsAfterWrite("artist")).toBeGreaterThan(0);
  });

  it.each([true, false])("rechecks a 404 before reporting absence (gone %s)", async (gone) => {
    lidarr.fail({ method: "DELETE", route: "artist/17", status: 404, body: {} });
    lidarr.onRequest(({ method }) => {
      if (method === "DELETE" && gone) lidarr.answerRead("artist", () => []);
    });
    const result = await removeArtist(context, artist, true);
    expect(result.warnings).toEqual([]);
    if (gone)
      expect(result).toMatchObject({ outcome: "not_in_library", files_deleted: false, errors: [] });
    else expect(result.errors).toMatchObject([{ code: "conflict" }]);
    expect(context.claims.size).toBe(0);
  });

  it("does not confirm a lost deletion when the local record survives under a different metadata id", async () => {
    const original = lidarr.artists().find((row) => row.id === 17);
    lidarr.loseWriteAnswers(true);
    lidarr.onRequest(({ method }) => {
      if (method === "DELETE")
        lidarr.answerRead("artist", (query) =>
          query.has("mbId") ? [] : [{ ...original, foreignArtistId: otherAlbum }],
        );
    });
    const result = await removeArtist(context, artist, true);
    expect(result.outcome).toBeUndefined();
    expect(result.warnings[0]).toMatch(/may.*background/u);
    expect(result.errors).toHaveLength(1);
  });

  it("refuses a library record that names no MusicBrainz id", async () => {
    lidarr.answerRead("artist", () => [{ id: 17, artistName: "Example" }]);
    const result = await removeArtist(context, artist, true);
    expect(result.errors).toMatchObject([{ code: "unexpected_response" }]);
    expect(writes()).toEqual([]);
  });

  it.each([
    "duplicate metadata id",
    "duplicate local id",
    "invalid id",
    "moved folder",
    "changed id",
  ] as const)("will not dispatch a deletion after reading a %s", async (problem) => {
    let reads = 0;
    lidarr.answerRead("artist", () => {
      const original = lidarr.artists().find((row) => row.id === 17);
      if (++reads === 1) return [original];
      switch (problem) {
        case "duplicate metadata id":
          return [original, { ...original, id: 19, foreignArtistId: ` ${artist} ` }];
        case "duplicate local id":
          return [original, { ...original, foreignArtistId: otherAlbum }];
        case "invalid id":
          return [{ ...original, id: 0 }];
        case "moved folder":
          return [{ ...original, path: "/another" }];
        case "changed id":
          return [{ ...original, id: 19 }];
      }
    });
    const result = await removeArtist(context, artist, true);
    expect(result.errors).toHaveLength(1);
    expect(result.outcome).toBeUndefined();
    expect(writes()).toEqual([]);
    expect(context.claims.size).toBe(0);
  });

  it.each([undefined, " ", null, { invalid: true }])(
    "requires a folder only for file deletion when both reads return %j",
    async (path) => {
      const original = lidarr.artists().find((row) => row.id === 17);
      if (!original) throw new Error("Expected the recorded artist");
      original.path = path;
      const refused = await removeArtist(context, artist, true);
      expect(refused.errors).toMatchObject([{ code: "unexpected_response" }]);
      expect(lidarr.requests.filter(({ route }) => route === "artist")).toHaveLength(2);
      expect(writes()).toEqual([]);
      const removed = await removeArtist(context, artist, false);
      expect(removed).toMatchObject({
        outcome: "removed",
        files_deleted: false,
        warnings: [],
        errors: [],
      });
      expect(writes()).toMatchObject([
        { method: "DELETE", route: "artist/17", query: { deleteFiles: "false" } },
      ]);
    },
  );

  it("withholds configured keys on success and after a refusal", async () => {
    const original = lidarr.artists().find((row) => row.id === 17);
    if (!original) throw new Error("Missing test artist");
    original.artistName = `Example ${lidarr.apiKey}`;
    lidarr.fail({
      method: "DELETE",
      route: "artist/17",
      status: 400,
      body: { message: lidarr.apiKey },
      times: 1,
    });
    const remove = () => removeArtist(context, artist, true);
    const refusal = await remove();
    expect(refusal.errors).toMatchObject([{ code: "upstream_rejection" }]);
    expect(refusal.warnings).toEqual([]);
    const removed = await remove();
    expect(removed.outcome).toBe("removed");
    expect(JSON.stringify([refusal, removed])).not.toContain(lidarr.apiKey);
  });

  it("refuses to echo another instance's configured key through a requested id", async () => {
    const key = artist.slice(-12);
    context = createMediaContext({ fetch: globalThis.fetch }, undefined, {
      ...lidarrInstanceEnvironment(lidarr),
      SONARR_URL: "https://example.invalid",
      SONARR_API_KEY: key,
    });
    const failed = await removeArtist(context, artist, true);
    expect(failed.errors).toMatchObject([{ code: "invalid_input" }]);
    expect(JSON.stringify(failed)).not.toContain(key);
    expect(lidarr.requests).toEqual([]);
  });

  it("refuses a configured key even after hidden text and casing have changed", async () => {
    context = createMediaContext({ fetch: globalThis.fetch }, undefined, {
      ...lidarrInstanceEnvironment(lidarr),
      SONARR_URL: "https://example.invalid",
      SONARR_API_KEY: "dead\u200bBEEF",
    });
    const id = "deadbeef-0000-4000-8000-000000000005";
    const failed = await removeArtist(context, id, true);
    expect(JSON.stringify(failed)).not.toContain("deadbeef");
    expect(failed.errors).toMatchObject([{ code: "invalid_input" }]);
    expect(lidarr.requests).toEqual([]);
  });
});

/**
 * Hold the first call's last read at the loopback server until the second
 * has queued for the same key. This proves overlap without a timer or a
 * scheduler assumption, and checks which claim was taken by both tools.
 */
async function overlap<A, B>(
  route: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
  key = artist,
) {
  let arrived!: () => void;
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let release!: () => void;
  const queued = new Promise<void>((resolve) => {
    release = resolve;
  });
  const claims: string[] = [];
  const run = state.titleLocks.run;
  state.titleLocks.run = (name, action) => {
    claims.push(name);
    const result = run(name, action);
    if (claims.length === 2) {
      release();
    }
    return result;
  };
  lidarr.onRequest((request) => {
    if (claims.length === 1 && request.route === route && request.method === "GET") {
      lidarr.onRequest(undefined);
      arrived();
      return queued;
    }
    return undefined;
  });
  const earlier = first();
  await ready;
  const results = await Promise.all([earlier, second()]);
  expect(claims).toEqual([`artist:${key}`, `artist:${key}`]);
  return results;
}

describe("adds and removals of one artist", () => {
  function alignCandidate() {
    // The recorded lookup candidate and held album were sanitized with
    // different artists. Keep the same parent after a deletion as before.
    const recorded = lidarr.albums().find((row) => row.id === 63);
    const parent = lidarr.artists().find((row) => row.id === 17);
    lidarr.queueAlbumCandidates([[{ ...recorded, artist: parent }]]);
  }

  const addOther = () => addTitle(context, { kind: "album", id: otherAlbum });

  it("publishes a queued add's parent before the artist lock is available", async () => {
    alignCandidate();
    const run = state.titleLocks.run;
    const hints: (string[] | undefined)[] = [];
    state.titleLocks.run = (key, action) => {
      hints.push(addingParents(state.titleLocks, "album", otherAlbum));
      return run(key, action);
    };
    const [, added] = await overlap("artist", () => removeArtist(context, artist, false), addOther);
    expect(added.outcome).toBe("added");
    expect(hints).toEqual([[], [artist]]);
    expect(addingParents(state.titleLocks, "album", otherAlbum)).toEqual([]);
  });

  it.each(["artist", "album"] as const)(
    "refuses a queued %s add after a folder deletion",
    async (kind) => {
      alignCandidate();
      const [deleted, added] = await overlap(
        "artist",
        () => removeArtist(context, artist, true),
        () =>
          kind === "album"
            ? addOther()
            : addTitle(context, { kind: "artist", id: artist, albums: "all" }),
      );
      expect(deleted.outcome).toBe("removed");
      expect(added.errors).toMatchObject([
        { code: "conflict", remediation: expect.stringMatching(/folder deletion/u) },
      ]);
      expect(writes()).toMatchObject([{ route: "artist/17" }]);
      expect((await addOther()).outcome).toBe("added");
    },
  );

  it("remembers a deletion that completes before the overlapping album lookup answers", async () => {
    alignCandidate();
    let outcome: string | undefined;
    lidarr.onRequest(({ route }) => {
      if (route !== "album/lookup") return;
      lidarr.onRequest(undefined);
      return removeArtist(context, artist, true).then((result) => {
        outcome = result.outcome;
      });
    });
    const added = await addOther();
    expect(outcome).toBe("removed");
    expect(added.errors).toMatchObject([{ code: "conflict" }]);
    expect(writes()).toMatchObject([{ route: "artist/17" }]);
  });

  it("refuses a queued add even if both deletion and confirmation lose their answers", async () => {
    alignCandidate();
    lidarr.loseWriteAnswers(true);
    const [deleted, added] = await overlap(
      "artist",
      () => removeArtist(context, artist, true),
      () => {
        lidarr.onRequest(({ method }) => {
          if (method === "DELETE")
            lidarr.fail({ method: "GET", route: "artist", status: 500, body: {}, times: 1 });
        });
        return addOther();
      },
    );
    expect(deleted.errors).toHaveLength(1);
    expect(added.errors).toMatchObject([{ code: "conflict" }]);
    expect(writes()).toMatchObject([{ route: "artist/17" }]);
  });

  it("adds an album with its artist as new after the artist is removed", async () => {
    alignCandidate();
    const [deleted, added] = await overlap(
      "artist",
      () => removeArtist(context, artist, false),
      addOther,
    );
    expect(deleted.outcome).toBe("removed");
    expect(added.outcome).toBe("added");
    expect(writes()).toMatchObject([
      { route: "artist/17" },
      { route: "album", body: { artist: { addOptions: { albumsToMonitor: [otherAlbum] } } } },
    ]);
  });

  it("adds an album only after removing a sibling album", async () => {
    lidarr.patchAlbum(63, { monitored: false });
    const [deleted, added] = await overlap("artist/17", () => removeAlbum(false), addOther);
    expect(deleted.outcome).toBe("removed");
    expect(added.outcome).toBe("added");
    expect(writes()).toMatchObject([
      { route: "album/monitor", body: { albumIds: [64], monitored: false } },
      { route: "album/monitor", body: { albumIds: [63], monitored: true } },
      { route: "command" },
    ]);
  });

  it.each([true, false])(
    "serializes file deletion with an add of the same album (add first %s)",
    async (first) => {
      const row = lidarr.albums().find((row) => row.id === 64);
      lidarr.queueAlbumCandidates([
        [{ ...row, artist: lidarr.artists().find((row) => row.id === 17) }],
      ]);
      const add = () => addTitle(context, { kind: "album", id: album });
      if (first) lidarr.patchAlbum(64, { monitored: false });
      if (first) {
        const [added, refused] = await overlap("artist/17", add, removeAlbum);
        expect(added.outcome).toBe("added");
        expect(refused.errors).toEqual([stillRunning("albums")]);
        expect(writes().map((request) => request.route)).toEqual(["album/monitor", "command"]);
        expect((await removeAlbum()).outcome).toBe("removed");
      } else {
        const [removed, refused] = await overlap("artist/17", removeAlbum, add);
        expect(removed.outcome).toBe("removed");
        expect(refused.errors[0]?.code).toBe("conflict");
        expect(writes().map((request) => request.route)).toEqual([
          "trackfile/bulk",
          "album/monitor",
        ]);
        expect((await add()).outcome).toBe("added");
      }
    },
  );

  it("serializes sibling file deletions under one artist claim", async () => {
    lidarr.patchAlbum(63, { monitored: true });
    const [first, second] = await overlap("artist/17", removeAlbum, () =>
      removeTitle(context, { kind: "album", id: otherAlbum, deleteFiles: true }),
    );
    expect([first.outcome, second.outcome]).toEqual(["removed", "removed"]);
    expect(writes()).toMatchObject([
      { route: "trackfile/bulk" },
      { route: "album/monitor", body: { albumIds: [64] } },
      { route: "trackfile/bulk" },
      { route: "album/monitor", body: { albumIds: [63] } },
    ]);
  });

  it("waits for an add creating an absent album and refuses until its artist settles", async () => {
    const id = "00000000-0000-4000-8000-000000000004";
    const parent = "00000000-0000-4000-8000-000000000006";
    const remove = () => removeTitle(context, { kind: "album", id, deleteFiles: true });
    const [added, refused] = await overlap(
      "artist",
      () => addTitle(context, { kind: "album", id }),
      () => {
        // The metadata source goes down while the album add is in flight.
        lidarr.fail({
          method: "GET",
          route: "album/lookup",
          status: 503,
          body: { message: "LidarrAPI down" },
          neverServed: true,
        });
        return remove();
      },
      parent,
    );
    expect(addingParents(context.titleLocks, "album", id)).toEqual([]);
    expect(added.outcome).toBe("added");
    expect(refused.errors).toMatchObject([{ code: "conflict" }]);
    expect(writes()).toMatchObject([{ route: "album" }]);
    const created = lidarr.artists().find((row) => row.foreignArtistId === parent);
    lidarr.settle(Number(created?.id));
    expect((await remove()).outcome).toBe("removed");
  });
});

/** How often a route was read after the last write, so what a test staged there was served. */
function readsAfterWrite(route: string): number {
  const last = lidarr.requests.map(({ method }) => method !== "GET").lastIndexOf(true);
  return lidarr.requests.slice(last + 1).filter((request) => request.route === route).length;
}

function removeAlbum(deleteFiles = true) {
  return removeTitle(context, { kind: "album", id: album, deleteFiles });
}

const retryLater =
  "Retry later; if it persists, ask this server's operator to check the source of albums.";
const checkVersion = "Ask this server's operator to check the version of the source of albums.";
const again =
  "the title again, make sure it is still the intended one, and remove it again with delete_files: true to finish. Some or all files may already be deleted.";
const thenFinish = `Then find ${again}`;
const onceCleared = `Once the operator says the cause is cleared, find ${again}`;
const waitToFinish = `Wait until what stopped this removal is over. ${thenFinish}`;
const unknownRemoval = {
  recoverable: false,
  remediation:
    "What this removal did is unknown. Do not repeat it: ask this server's operator to check what it did.",
};
const incompleteDeletion = {
  code: "partial_failure",
  message: "Some or all requested files are gone. This call did not stop monitoring.",
};
const unconfirmedRemoval = {
  code: "partial_failure",
  message: "The files were deleted, but removal from the library could not be confirmed.",
};
const conflicting = {
  code: "conflict",
  message: "the source of albums reported a conflicting change",
};
const unusable = {
  code: "unexpected_response",
  message: "the source of albums answered in a way this server cannot use",
};
const limited = {
  code: "rate_limit",
  message: "the source of albums is limiting requests",
  recoverable: true,
  remediation: "Wait before retrying.",
};

/** Finds the title of a stopped removal again, and removes it only if it is still the intended one. */
async function removeOnceFound(
  { id, title }: RemoveResult,
  shown = 64,
): Promise<RemoveResult | undefined> {
  lidarr.answerRead("album/lookup", () =>
    lidarr
      .albums()
      .filter((row) => row.id === shown)
      .map((row) => ({ ...row, artist: lidarr.artists().find(({ id }) => id === row.artistId) })),
  );
  const { titles } = await findTitles(context, { kind: "album", text: String(title) });
  expect(titles).toHaveLength(1);
  const [found] = titles;
  if (!found || found.id !== id || found.title !== title) return undefined;
  return removeTitle(context, { kind: "album", id: found.id, deleteFiles: true });
}

function expectNoFilesDeleted(result: RemoveResult | undefined) {
  if (!result) throw new Error("expected a removal");
  expect(result).toMatchObject({ outcome: "removed", files_deleted: false, errors: [] });
  const tool = mediaToolDefinitions.find((tool) => tool.name === "media_remove");
  expect(tool?.summarize(result)).toBe(`media_remove: removed album ${album}, no files deleted`);
}

function files() {
  return lidarr
    .trackFiles()
    .filter((file) => file.albumId === 64)
    .map((file) => file.id);
}

/** Answers every request for a route with a failure until the returned function clears it. */
function failUntilCleared(failure: LidarrFailure & { readonly route: string }): () => void {
  lidarr.onRequest(({ method, route }) => {
    if (method === failure.method && route === failure.route) lidarr.fail({ ...failure, times: 1 });
  });
  return () => lidarr.onRequest(undefined);
}

/** Lets something else happen right after the files were deleted. */
function changeAfterDeletion(change: () => void) {
  lidarr.onRequest(({ route }) => {
    if (route !== "trackfile" || !writes().length) return;
    lidarr.onRequest(undefined);
    change();
  });
}

function monitored() {
  return lidarr.albums().find((row) => row.id === 64)?.monitored;
}

describe("album removal", () => {
  it.each(["album", "artist", "path", "file id", "extra file"])(
    "refuses bulk deletion when an intervening artist check changes a track's %s",
    async (change) => {
      let listed = false;
      lidarr.onRequest(({ route }) => {
        if (route === "trackfile") listed = true;
        if (route !== "artist/17" || !listed) return;
        const file = lidarr.trackFiles().find(({ id }) => id === 404);
        if (!file) throw new Error("expected file");
        if (change === "album") file.albumId = 63;
        if (change === "artist") file.artistId = 18;
        if (change === "path") file.path = "/different/file";
        if (change === "file id") file.id = 980;
        if (change === "extra file") {
          const other = lidarr.trackFiles().find(({ albumId }) => albumId === 63);
          if (!other) throw new Error("expected sibling");
          other.albumId = 64;
        }
      });
      const result = await removeAlbum();
      expect(result.errors[0]?.code).toBe(change === "artist" ? "unexpected_response" : "conflict");
      expect(writes()).toEqual([]);
      expect(monitored()).toBe(true);
      expect(context.claims.size).toBe(0);
    },
  );

  it("compares the same files independently of their listing order", async () => {
    let reads = 0;
    lidarr.answerRead("trackfile", () =>
      ++reads === 2 ? [...lidarr.trackFiles()].reverse() : lidarr.trackFiles(),
    );
    expect((await removeAlbum()).outcome).toBe("removed");
    expect(files()).toEqual([]);
  });

  it.each(["missing", "unmonitored"])(
    "refuses a stale %s answer when the first scan adds the album",
    async (state) => {
      let scanned = false;
      const parent = lidarr.artists().find(({ id }) => id === 17);
      const row = lidarr.albums().find(({ id }) => id === 64);
      lidarr.rearm(17);
      lidarr.answerRead("album", () =>
        !scanned && state === "missing" ? [] : [{ ...row, artist: parent, monitored: scanned }],
      );
      lidarr.answerRead("album/lookup", () => [{ ...row, artist: parent }]);
      lidarr.onRequest(({ route }) => {
        if (route === "artist/17") {
          lidarr.settle(17);
          scanned = true;
        }
      });
      expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict" }]);
      expect(scanned).toBe(true);
      expect(writes()).toEqual([]);
    },
  );

  it.each(["failed", "empty"])(
    "rules out pending setup when the parent lookup is %s",
    async (mode) => {
      lidarr.answerRead("album", () => []);
      if (mode === "failed") {
        lidarr.fail({ method: "GET", route: "album/lookup", status: 503, body: {} });
      } else {
        lidarr.answerRead("album/lookup", () => []);
      }
      lidarr.rearm(17);
      expect((await removeAlbum()).errors).toEqual([stillRunning("albums")]);
      expect(lidarr.requests.some(({ route }) => route === "album/lookup")).toBe(true);
      lidarr.settle(17);
      expect((await removeAlbum()).outcome).toBe("not_in_library");
      expect(writes()).toEqual([]);
    },
  );

  it.each(["before", "during"])(
    "waits for adds with more artists than can be followed (known %s the call)",
    async (when) => {
      const id = "00000000-0000-4000-8000-000000000099";
      const remove = () => removeTitle(context, { kind: "album", id });
      const refused = await withTitleWrite(state.titleLocks, (write) => {
        const fill = () => {
          for (let index = 0; index < 64; index += 1) {
            write.rememberParent(`album:${id}`, `example-${String(index)}`);
          }
        };
        if (when === "before") fill();
        else
          lidarr.onRequest(({ route }) => {
            if (route === "album/lookup") fill();
          });
        return remove();
      });
      lidarr.onRequest(undefined);
      expect(refused.errors).toEqual([stillRunning("albums")]);
      expect((await remove()).outcome).toBe("not_in_library");
      expect(writes()).toEqual([]);
    },
  );

  it("checks the local membership reservation after an unmonitored album moves", async () => {
    const adapter = context.registry.adapter("lidarr");
    if (!adapter) throw new Error("Expected adapter");
    const reservation = await reserveAlbumRemoval(
      context,
      adapter,
      album,
      { id: 64, parent: { id: 17, externalId: artist } },
      false,
    );
    if (!reservation.ok) throw new Error("Expected reservation");
    const id = "00000000-0000-4000-8000-000000000096";
    lidarr.patchAlbum(64, { artistId: 18, foreignAlbumId: id, monitored: false });
    const remove = () => removeTitle(context, { kind: "album", id, deleteFiles: true });
    expect((await remove()).errors[0]?.code).toBe("conflict");
    reservation.release();
    expect((await remove()).outcome).toBe("not_in_library");
    expect(writes()).toEqual([]);
  });

  it.each([true, false])(
    "reports a settled absence despite a sibling import (unanswered %s)",
    async (unanswered) => {
      const claims = context.claims;
      const owner = "lidarr\u0000id:import";
      expect(claims.tryClaim(owner)).toBe("claimed");
      expect(
        claims.tryClaimTargets(
          owner,
          ["lidarr\u0000album:63"],
          [folderTarget("lidarr", 17), sourceBarriers("lidarr", "import").shared],
        ),
      ).toBe(true);
      if (unanswered) {
        claims.markPending(owner, {
          action: "import",
          kind: "album",
          application: "lidarr",
          mediaId: 17,
          unitIds: [63],
          attemptedAt: 0,
        });
      }
      lidarr.patchAlbum(64, { monitored: false });
      expect(await removeAlbum()).toMatchObject({
        outcome: "not_in_library",
        files_deleted: false,
        errors: [],
      });
      expect(claims.size).toBe(1);
      expect(writes()).toEqual([]);
      lidarr.patchAlbum(64, { monitored: true });
      const { errors } = await removeAlbum();
      expect(errors).toEqual([
        unanswered
          ? {
              code: "conflict",
              message: `An unanswered album import holds its files and blocks ${blockedChanges}.`,
              recoverable: false,
              remediation: `An unanswered album import holds its album and files and blocks ${blockedChanges} until this server restarts. Ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server.`,
            }
          : stillRunning("albums"),
      ]);
      expect(writes()).toEqual([]);
      if (!unanswered) {
        claims.release(owner);
        expect((await removeAlbum()).outcome).toBe("removed");
      }
    },
  );

  it.each([true, false])(
    "reconciles a monitoring 409 after the change took effect (delete files %s)",
    async (deleteFiles) => {
      lidarr.fail({ method: "PUT", route: "album/monitor", status: 409, body: {} });
      lidarr.onRequest(({ method }) => {
        if (method === "PUT") lidarr.patchAlbum(64, { monitored: false });
      });
      expect(await removeAlbum(deleteFiles)).toMatchObject({
        outcome: "removed",
        files_deleted: deleteFiles,
        errors: [],
      });
      expect(context.claims.size).toBe(0);
    },
  );

  it.each(["before", "after"])("checks the artist again %s bulk deletion", async (when) => {
    let reads = 0;
    lidarr.onRequest(({ route }) => {
      if (route === "trackfile" && ++reads === (when === "before" ? 1 : 3)) lidarr.rearm(17);
    });
    const result = await removeAlbum();
    const partial = {
      ...unconfirmedRemoval,
      recoverable: true,
      remediation: waitToFinish,
    };
    expect(result.errors).toEqual(
      when === "before"
        ? [stillRunning("albums")]
        : [partial, { ...stillRunning("albums"), remediation: waitToFinish }],
    );
    expect(writes().map(({ route }) => route)).toEqual(when === "before" ? [] : ["trackfile/bulk"]);
    expect(monitored()).toBe(true);
    expect(context.claims.size).toBe(0);

    lidarr.onRequest(undefined);
    lidarr.settle(17);
    const finished = await (when === "before" ? removeAlbum() : removeOnceFound(result));
    expect(finished?.outcome).toBe("removed");
    expect(monitored()).toBe(false);
  });

  it.each([
    ["taken out of the library", { monitored: false }],
    ["gone", undefined],
  ])("advises no other removal once the album is %s", async (_, change) => {
    changeAfterDeletion(() => {
      if (change) lidarr.patchAlbum(64, change);
      else lidarr.answerRead("album", () => []);
    });
    const result = await removeAlbum();
    const advice = {
      message: "Another change took the title out of the library.",
      recoverable: false,
      remediation:
        "The title is no longer in the library, so removing it again does nothing. Some or all files may already be deleted.",
    };
    expect(result.files_deleted).toBe(true);
    expect(result.errors).toEqual([
      { code: "partial_failure", ...advice },
      { code: "conflict", ...advice },
    ]);
    expect((await removeAlbum()).outcome).toBe("not_in_library");
    expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
  });

  it.each([
    ["album", { foreignAlbumId: "00000000-0000-4000-8000-000000000099" }],
    ["artist", { artistId: 18 }],
  ])("asks to find the album again once its %s changed after the deletion", async (_, change) => {
    changeAfterDeletion(() => lidarr.patchAlbum(64, change));
    const result = await removeAlbum();
    const advice = {
      recoverable: true,
      remediation: `The album or its artist changed. Find ${again}`,
    };
    expect(result.files_deleted).toBe(true);
    expect(result.errors).toEqual([
      { ...unconfirmedRemoval, ...advice },
      { ...conflicting, ...advice },
    ]);
    expect(monitored()).toBe(true);

    // The album is still the intended one, under the id and the artist it has now.
    const row = lidarr.albums().find((row) => row.id === 64);
    const by = lidarr.artists().find(({ id }) => id === row?.artistId);
    const now = {
      id: String(row?.foreignAlbumId),
      title: `${String(by?.artistName)} \u2013 ${String(row?.title)}`,
    };
    expect((await removeOnceFound({ ...result, ...now }))?.outcome).toBe("removed");
    expect(monitored()).toBe(false);
  });

  it("does not repeat a stopped removal where the lookup shows another title", async () => {
    changeAfterDeletion(() =>
      lidarr.fail({ method: "GET", route: "album", status: 429, body: {}, times: 1 }),
    );
    const stopped = await removeAlbum();
    expect(stopped.errors[0]?.remediation).toBe(waitToFinish);
    expect(await removeOnceFound(stopped, 65)).toBeUndefined();
    expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
    expect(monitored()).toBe(true);
  });

  it("waits out an outage that stopped a removal after the deletion", async () => {
    changeAfterDeletion(() =>
      lidarr.fail({ method: "GET", route: "album", status: 429, body: {}, times: 1 }),
    );
    const stopped = await removeAlbum();
    expect(stopped.errors).toEqual([
      { ...unconfirmedRemoval, recoverable: true, remediation: waitToFinish },
      { ...limited, remediation: waitToFinish },
    ]);
    expectNoFilesDeleted(await removeOnceFound(stopped));
  });

  it("names the lookup that still works where a metadata outage stopped a removal", async () => {
    const outage = { status: 503, body: { message: "LidarrAPI down" }, times: 1 };
    changeAfterDeletion(() => {
      lidarr.fail({ method: "GET", route: "album", ...outage });
      lidarr.fail({ method: "GET", route: "album/lookup", ...outage });
    });
    const stopped = await removeAlbum();
    const advice = {
      recoverable: true,
      remediation: `Wait until what stopped this removal is over. Until then, media_status can still check the title by its id if it is in the library. ${thenFinish}`,
    };
    const failing = {
      code: "metadata_unavailable",
      message: "the metadata source of albums is failing",
    };
    expect(stopped.errors).toEqual([
      { ...unconfirmedRemoval, ...advice },
      { ...failing, ...advice },
    ]);
    expect(readsAfterWrite("album")).toBe(1);

    // While the outage lasts, a search fails and the title's status does not.
    const search = await findTitles(context, { kind: "album", text: "Example Album" });
    expect(search.errors).toMatchObject([failing]);
    lidarr.answerRead("queue/details", () => []);
    expect(await readStatus(context, { kind: "album", id: album })).toMatchObject({
      id: album,
      monitored: true,
      errors: [],
    });

    expectNoFilesDeleted(await removeOnceFound(stopped));
    expect(monitored()).toBe(false);
  });

  it.each([
    [
      401,
      "upstream_authentication",
      "the source of albums refused this server's credentials",
      "Ask this server's operator to correct the credentials for the source of albums.",
    ],
    [
      400,
      "upstream_rejection",
      "the source of albums refused the request",
      "Sending the same request again will not help. Ask this server's operator to check why the source of albums refused it.",
    ],
    [409, "conflict", conflicting.message, retryLater],
    [429, "rate_limit", limited.message, limited.remediation],
  ])(
    "names what HTTP %i needs first where it stopped a removal after the deletion",
    async (status, code, message, plain) => {
      const recoverable = code === "conflict" || code === "rate_limit";
      const remediation = recoverable ? waitToFinish : `${plain} ${onceCleared}`;
      const clear = failUntilCleared({ method: "PUT", route: "album/monitor", status, body: {} });
      const stopped = await removeAlbum();
      expect(stopped.files_deleted).toBe(true);
      expect(stopped.errors).toEqual([
        { ...unconfirmedRemoval, recoverable, remediation },
        { code, message, recoverable, remediation },
      ]);
      expect(files()).toEqual([]);
      const others = lidarr.trackFiles().map(({ id }) => id);

      // Until the refusal is over, removing the album again only meets it again.
      const repeated = await removeOnceFound(stopped);
      expect(repeated?.outcome).toBeUndefined();
      expect(repeated?.errors).toEqual([{ code, message, recoverable, remediation: plain }]);
      expect(writes()).toMatchObject([
        { route: "trackfile/bulk" },
        { route: "album/monitor" },
        { route: "album/monitor" },
      ]);
      expect(lidarr.trackFiles().map(({ id }) => id)).toEqual(others);
      expect(monitored()).toBe(true);

      clear();
      expectNoFilesDeleted(await removeOnceFound(stopped));
      expect(monitored()).toBe(false);
    },
  );

  it("deletes just this album's files, then unmonitors it, once across overlapping calls", async () => {
    const [first, second] = await Promise.all([removeAlbum(), removeAlbum()]);
    expect([first, second]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "album",
          id: album,
          outcome: "removed",
          files_deleted: true,
          warnings: [],
          errors: [],
        }),
        expect.objectContaining({ outcome: "not_in_library", files_deleted: false, errors: [] }),
      ]),
    );
    expect(lidarr.requests.filter((request) => request.route === "trackfile")).toMatchObject([
      { query: { albumId: "64" } },
      { query: { albumId: "64" } },
      { query: { albumId: "64" } },
      { query: { albumId: "64" } },
    ]);
    expect(writes()).toMatchObject([
      {
        method: "DELETE",
        route: "trackfile/bulk",
        body: { trackFileIds: [404, 405, 406, 407, 408, 409, 410] },
      },
      { method: "PUT", route: "album/monitor", body: { albumIds: [64], monitored: false } },
    ]);
    expect(files()).toEqual([]);
    expect(monitored()).toBe(false);
  });

  it("keeps the files when asked and on a retry asking for deletion", async () => {
    const before = files();
    expect(await removeAlbum(false)).toMatchObject({ outcome: "removed", files_deleted: false });
    expect(await removeAlbum()).toMatchObject({ outcome: "not_in_library", files_deleted: false });
    expect(writes()).toMatchObject([{ route: "album/monitor" }]);
    expect(files()).toEqual(before);
  });

  it("leaves monitoring alone after whole and partial failure, retrying only remaining files", async () => {
    lidarr.fail({
      method: "DELETE",
      route: "trackfile/bulk",
      status: 409,
      body: { message: lidarr.apiKey },
      times: 1,
    });
    const failed = await removeAlbum();
    expect(failed.errors).toEqual([{ ...conflicting, recoverable: true, remediation: retryLater }]);
    expect(JSON.stringify(failed)).not.toContain(lidarr.apiKey);
    expect(failed.outcome).toBeUndefined();
    expect(monitored()).toBe(true);
    lidarr.failBulkDeletionAfter(3);
    const partial = await removeAlbum();
    expect(partial.errors).toEqual([
      { ...incompleteDeletion, recoverable: true, remediation: waitToFinish },
    ]);
    expect(partial.files_deleted).toBeUndefined();
    expect(monitored()).toBe(true);
    expect(files()).toEqual([407, 408, 409, 410]);
    expect(await removeOnceFound(partial)).toMatchObject({
      outcome: "removed",
      files_deleted: true,
      errors: [],
    });
    expect(writes()).toMatchObject([
      { route: "trackfile/bulk" },
      { route: "trackfile/bulk" },
      { route: "trackfile/bulk", body: { trackFileIds: [407, 408, 409, 410] } },
      { route: "album/monitor" },
    ]);
    expect(monitored()).toBe(false);
  });

  it("reports confirmed deletion when unmonitoring fails and retries only the monitoring", async () => {
    lidarr.fail({ method: "PUT", route: "album/monitor", status: 409, body: {}, times: 1 });
    const stopped = await removeAlbum();
    expect(stopped).toMatchObject({
      files_deleted: true,
      errors: [
        { ...unconfirmedRemoval, recoverable: true, remediation: waitToFinish },
        { ...conflicting, recoverable: true, remediation: waitToFinish },
      ],
    });
    expect(monitored()).toBe(true);
    expect(files()).toEqual([]);
    expectNoFilesDeleted(await removeOnceFound(stopped));
    expect(writes()).toMatchObject([
      { route: "trackfile/bulk" },
      { route: "album/monitor" },
      { route: "album/monitor" },
    ]);
  });

  it("allows a refused monitoring-only request to retry without asking to delete files", async () => {
    lidarr.fail({ method: "PUT", route: "album/monitor", status: 409, body: {}, times: 1 });
    const failed = await removeTitle(context, { kind: "album", id: album });
    expect(failed.errors).toMatchObject([{ code: "conflict", recoverable: true }]);
    expect(failed.errors[0]?.remediation).not.toContain("delete");
    expect(context.claims.size).toBe(0);
    expectNoFilesDeleted(await removeAlbum(false));
    expect(writes().map((request) => request.method)).toEqual(["PUT", "PUT"]);
  });

  it("reports disappearance before monitoring as a no-op when no files were deleted", async () => {
    lidarr.onRequest((request) => {
      if (request.route === "album/monitor") {
        lidarr.monitorOnly([]);
        lidarr.answerRead("album", () => []);
      }
    });
    expect(await removeAlbum(false)).toMatchObject({
      outcome: "not_in_library",
      files_deleted: false,
      errors: [],
      warnings: [],
    });
    expect(writes()).toMatchObject([{ route: "album/monitor" }]);
  });

  it("retains a partial failure if the album disappears after a file deletion", async () => {
    lidarr.onRequest((request) => {
      if (request.route === "album/monitor") {
        lidarr.monitorOnly([]);
        lidarr.answerRead("album", () => []);
      }
    });
    const failed = await removeAlbum();
    expect(failed.outcome).toBeUndefined();
    expect(failed.files_deleted).toBe(true);
    expect(failed.errors).toEqual([
      { ...unconfirmedRemoval, ...unknownRemoval },
      { ...unusable, ...unknownRemoval },
    ]);
    expect(writes()).toMatchObject([{ route: "trackfile/bulk" }, { route: "album/monitor" }]);
    expect(readsAfterWrite("album")).toBeGreaterThan(0);
  });

  it("does not treat an unreadable monitoring result as disappearance", async () => {
    lidarr.onRequest((request) => {
      if (request.route === "album/monitor") {
        lidarr.fail({ method: "GET", route: "album", status: 500, body: {} });
      }
    });
    const failed = await removeAlbum(false);
    expect(failed.outcome).toBeUndefined();
    expect(failed.errors).toMatchObject([{ code: "unexpected_response" }]);
  });

  it("removes nothing twice once an unavailable application answers again after the change", async () => {
    lidarr.onRequest(({ route }) => {
      if (route === "album/monitor")
        lidarr.fail({ method: "GET", route: "album", status: 503, body: {}, times: 1 });
    });
    expect((await removeAlbum(false)).errors).toEqual([
      {
        code: "unavailable_application",
        message: "the source of albums is unavailable",
        recoverable: true,
        remediation:
          "Retry later; if it persists, ask this server's operator to check the source of albums.",
      },
    ]);

    expect((await removeAlbum(false)).outcome).toBe("not_in_library");
    expect(monitored()).toBe(false);
    expect(writes().map(({ route }) => route)).toEqual(["album/monitor"]);
  });

  it.each([true, false])(
    "retries once the reading after an answered monitoring change works again (files deleted: %s)",
    async (deleteFiles) => {
      lidarr.onRequest(({ route }) => {
        if (route === "album/monitor")
          lidarr.fail({ method: "GET", route: "album", status: 429, body: {}, times: 1 });
      });
      const first = await removeAlbum(deleteFiles);
      expect(first.errors).toEqual(
        deleteFiles
          ? [
              { ...unconfirmedRemoval, recoverable: true, remediation: waitToFinish },
              { ...limited, remediation: waitToFinish },
            ]
          : [limited],
      );

      const again = await (deleteFiles ? removeOnceFound(first) : removeAlbum(false));
      expect(again?.outcome).toBe("not_in_library");
      expect(monitored()).toBe(false);
      expect(writes().filter(({ route }) => route === "album/monitor")).toHaveLength(1);
    },
  );

  it.each([
    ["before", ["album/monitor"], "removed"],
    ["after", [], "not_in_library"],
  ] as const)(
    "finishes a removal once the outage that answered 503 %s the monitoring change is over",
    async (when, followUp, outcome) => {
      const write = when === "before" ? "trackfile/bulk" : "album/monitor";
      lidarr.onRequest(({ method, route }) => {
        if (method !== "GET" && route === write)
          lidarr.fail({ method: "GET", route: "album", status: 503, body: {}, times: 1 });
      });
      const stopped = await removeAlbum();
      const advice = { recoverable: true, remediation: waitToFinish };
      expect(stopped.errors).toEqual([
        { ...unconfirmedRemoval, ...advice },
        {
          code: "unavailable_application",
          message: "the source of albums is unavailable",
          ...advice,
        },
      ]);
      const sent = writes().length;
      expect(writes().at(-1)?.route).toBe(write);

      const finished = await removeOnceFound(stopped);

      expect(finished).toMatchObject({ outcome, errors: [] });
      expect(
        writes()
          .slice(sent)
          .map(({ route }) => route),
      ).toEqual(followUp);
      expect(monitored()).toBe(false);
    },
  );

  it("does not report a removal the monitoring write left unapplied", async () => {
    lidarr.monitorOnly([]);
    const failed = await removeAlbum(false);
    expect(failed.outcome).toBeUndefined();
    expect(failed.errors).toEqual([{ ...unusable, ...unknownRemoval }]);
    expect(writes()).toMatchObject([{ route: "album/monitor" }]);
    expect(readsAfterWrite("album")).toBeGreaterThan(0);
  });

  it.each([true, false])(
    "leaves an album monitored when files arrive after a listing (initially empty: %s)",
    async (empty) => {
      // Simulate an import racing the removal. One or more of the recorded
      // files appear only after the first listing has been answered.
      let reads = 0;
      lidarr.answerRead("trackfile", () => {
        const current = lidarr.trackFiles().filter((row) => row.albumId === 64);
        return ++reads <= (empty ? 1 : 2) ? (empty ? [] : current.slice(0, -1)) : current;
      });
      const failed = await removeAlbum();
      expect(failed.outcome).toBeUndefined();
      expect(failed.files_deleted).toBeUndefined();
      expect(failed.errors).toEqual([
        empty
          ? {
              ...conflicting,
              recoverable: true,
              remediation: "Find the title again to see its current state, then retry.",
            }
          : { ...incompleteDeletion, recoverable: true, remediation: `Find ${again}` },
      ]);
      expect(monitored()).toBe(true);
      expect(writes().map((request) => request.route)).toEqual(empty ? [] : ["trackfile/bulk"]);
      const remaining = files();
      expect(remaining).toHaveLength(empty ? 7 : 1);
      expect(await removeOnceFound(failed)).toMatchObject({
        outcome: "removed",
        files_deleted: true,
        errors: [],
      });
      expect(writes().slice(-2)).toMatchObject([
        { route: "trackfile/bulk", body: { trackFileIds: remaining } },
        { route: "album/monitor" },
      ]);
      expect(files()).toEqual([]);
    },
  );

  it.each([true, false])(
    "keeps monitoring when an import arrives during the final artist read (initially empty %s)",
    async (empty) => {
      // Hold back recorded tracks until the artist read between the last
      // empty listing and the PUT, as an independent import could do.
      let arrived = false;
      let listed = false;
      lidarr.answerRead("trackfile", () => {
        listed = true;
        const current = lidarr.trackFiles().filter((file) => file.albumId === 64);
        if (arrived) return current;
        return empty ? [] : current.filter((file) => file.id !== 410);
      });
      lidarr.onRequest(({ route }) => {
        if (route === "artist/17" && listed && (empty || writes().length)) arrived = true;
      });
      const result = await removeAlbum();
      expect(arrived).toBe(true);
      expect(result.errors).toMatchObject([
        { code: empty ? "conflict" : "partial_failure", recoverable: true },
      ]);
      expect(result.outcome).toBeUndefined();
      expect(result.files_deleted).toBeUndefined();
      expect(monitored()).toBe(true);
      expect(writes().map((request) => request.route)).toEqual(empty ? [] : ["trackfile/bulk"]);
      const remaining = files();
      expect(remaining).toHaveLength(empty ? 7 : 1);
      expect(await removeOnceFound(result)).toMatchObject({
        outcome: "removed",
        files_deleted: true,
      });
      expect(writes().slice(-2)).toMatchObject([
        { route: "trackfile/bulk", body: { trackFileIds: remaining } },
        { route: "album/monitor" },
      ]);
      const put = lidarr.requests.findIndex(({ method }) => method === "PUT");
      expect(lidarr.requests[put - 1]).toMatchObject({
        method: "GET",
        route: "trackfile",
        query: { albumId: "64" },
      });
    },
  );

  it.each([3, 4])(
    "reports partial failure when post-delete listing %s is unreadable",
    async (listing) => {
      let reads = 0;
      let cleared = false;
      lidarr.answerRead("trackfile", () =>
        ++reads >= listing && !cleared ? [{ id: 404 }] : lidarr.trackFiles(),
      );
      const failed = await removeAlbum();
      expect(failed.outcome).toBeUndefined();
      const cause = {
        ...unusable,
        recoverable: false,
        remediation: `${checkVersion} ${onceCleared}`,
      };
      expect(failed.errors).toEqual([{ ...cause, ...incompleteDeletion }, cause]);
      expect(reads).toBe(listing);
      expect(monitored()).toBe(true);
      expect(files()).toEqual([]);
      expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
      const others = lidarr.trackFiles().map(({ id }) => id);

      // Until the listing is readable, removing the album again stops at it.
      const repeated = await removeOnceFound(failed);
      expect(repeated?.outcome).toBeUndefined();
      expect(repeated?.errors).toEqual([
        { ...unusable, recoverable: false, remediation: checkVersion },
      ]);
      expect(reads).toBe(listing + 1);
      expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
      expect(lidarr.trackFiles().map(({ id }) => id)).toEqual(others);
      expect(monitored()).toBe(true);

      cleared = true;
      expectNoFilesDeleted(await removeOnceFound(failed));
      expect(monitored()).toBe(false);
    },
  );

  it("does not claim a deletion when there were no files", async () => {
    lidarr.answerRead("trackfile", () => []);
    expectNoFilesDeleted(await removeAlbum());
    const put = lidarr.requests.findIndex(({ method }) => method === "PUT");
    expect(lidarr.requests[put - 1]).toMatchObject({
      method: "GET",
      route: "trackfile",
      query: { albumId: "64" },
    });
    expect(writes()).toMatchObject([{ route: "album/monitor" }]);
  });

  it("matches the album locally if the source ignores the file filter", async () => {
    lidarr.answerRead("trackfile", () => lidarr.trackFiles());
    const others = lidarr.trackFiles().filter((file) => file.albumId !== 64);
    expect(others.length).toBeGreaterThan(0);
    expect((await removeAlbum()).outcome).toBe("removed");
    expect(lidarr.trackFiles()).toEqual(others);
  });

  it.each<[string, number | "timeout", unknown]>([
    ["unreadable", 200, [{ id: 404 }]],
    ["refused", 401, {}],
    ["limited", 429, {}],
    ["late", "timeout", {}],
  ])(
    "sends a failed deletion to the operator when the listing after it is %s",
    async (_, status, body) => {
      let reads = 0;
      let served = false;
      const client = context.registry.adapter("lidarr")?.client;
      if (!client) throw new Error("Expected client");
      lidarr.onRequest(({ method, route }) => {
        if (method !== "GET" || route !== "trackfile" || ++reads !== 3 || status === "timeout")
          return;
        served = true;
        lidarr.fail({ method, route, status, body, times: 1 });
      });
      const get = client.get;
      client.get = async (path, query) => {
        if (status !== "timeout" || path !== "trackfile" || reads < 2) return get(path, query);
        client.get = get;
        served = true;
        throw new UpstreamError("timeout", { application: "lidarr", operation: path });
      };
      lidarr.failBulkDeletionAfter(2);
      const result = await removeAlbum();
      expect(served).toBe(true);
      expect(result.errors).toEqual([{ ...conflicting, ...unknownRemoval }]);
      expect(result.warnings).toEqual([
        `Some files may already have been deleted. This call did not stop monitoring. ${unknownRemoval.remediation}`,
      ]);
      expect(result.files_deleted).toBeUndefined();
      expect(monitored()).toBe(true);
      expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
    },
  );

  it("names what HTTP 405 needs first where the deletion took some of the files", async () => {
    const refusal = { method: "DELETE", route: "trackfile/bulk", status: 405, body: {}, times: 1 };
    lidarr.onRequest(({ method }) => {
      if (method !== "DELETE") return;
      const gone = lidarr.trackFiles().find((file) => file.id === 404);
      if (gone) gone.albumId = 63;
      lidarr.fail(refusal);
    });
    const result = await removeAlbum();
    expect(result.errors).toEqual([
      {
        ...incompleteDeletion,
        recoverable: false,
        remediation: `${checkVersion} ${onceCleared}`,
      },
    ]);
    expect(result.files_deleted).toBeUndefined();
    expect(monitored()).toBe(true);
    expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
    const left = [405, 406, 407, 408, 409, 410];
    expect(files()).toEqual(left);
    const all = lidarr.trackFiles().map(({ id }) => id);

    // Until the refusal is over, removing the album again only meets it again.
    const repeated = await removeOnceFound(result);
    expect(repeated?.outcome).toBeUndefined();
    expect(repeated?.errors).toEqual([
      { ...unusable, recoverable: false, remediation: checkVersion },
    ]);
    expect(writes()).toMatchObject([
      { route: "trackfile/bulk" },
      { route: "trackfile/bulk", body: { trackFileIds: left } },
    ]);
    expect(lidarr.trackFiles().map(({ id }) => id)).toEqual(all);
    expect(monitored()).toBe(true);

    lidarr.onRequest(undefined);
    expect(await removeOnceFound(result)).toMatchObject({
      outcome: "removed",
      files_deleted: true,
      errors: [],
    });
    expect(files()).toEqual([]);
    expect(monitored()).toBe(false);
  });

  it.each([
    [true, "unreadable"],
    [true, "gone"],
    [false, "unreadable"],
    [false, "gone"],
  ])(
    "sends a monitoring change that failed to the operator (files deleted: %s, album then %s)",
    async (deleteFiles, then) => {
      lidarr.fail({ method: "PUT", route: "album/monitor", status: 409, body: {}, times: 1 });
      lidarr.onRequest(({ route }) => {
        if (route !== "album/monitor") return;
        if (then === "gone") lidarr.answerRead("album", () => []);
        else lidarr.fail({ method: "GET", route: "album", status: 500, body: {} });
      });
      const result = await removeAlbum(deleteFiles);
      expect(result.outcome).toBeUndefined();
      expect(result.errors).toEqual([
        ...(deleteFiles ? [{ ...unconfirmedRemoval, ...unknownRemoval }] : []),
        { ...conflicting, ...unknownRemoval },
      ]);
      expect(writes().filter(({ route }) => route === "album/monitor")).toHaveLength(1);
      expect(readsAfterWrite("album")).toBeGreaterThan(0);
    },
  );

  it("does not warn about file loss when the bulk deletion was rejected", async () => {
    let reads = 0;
    lidarr.answerRead("trackfile", () => (++reads <= 2 ? lidarr.trackFiles() : [{ id: 404 }]));
    lidarr.fail({ method: "DELETE", route: "trackfile/bulk", status: 401, body: {} });
    expect(await removeAlbum()).toMatchObject({
      warnings: [],
      errors: [{ code: "upstream_authentication" }],
    });
    expect(monitored()).toBe(true);
  });

  it("refuses a record without a MusicBrainz id", async () => {
    lidarr.answerRead("album", () => [{ id: 64, artistId: 17, monitored: true }]);
    expect((await removeAlbum()).errors).toMatchObject([{ code: "unexpected_response" }]);
    expect(writes()).toEqual([]);
  });

  it("retakes the claim of a new parent but refuses an album that moves twice", async () => {
    let reads = 0;
    lidarr.onRequest((request) => {
      if (request.route === "album" && ++reads === 2) {
        lidarr.patchAlbum(64, { artistId: 18 });
      }
      if (reads === 3) {
        lidarr.patchAlbum(64, { artistId: 19 });
      }
    });
    expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict" }]);
    expect(reads).toBe(3);
    expect(writes()).toEqual([]);
  });

  it("still reports a missing album when the metadata service is down", async () => {
    lidarr.answerRead("album", () => []);
    lidarr.fail({
      method: "GET",
      route: "album/lookup",
      status: 503,
      body: { message: "LidarrAPI down" },
    });
    expect(await removeAlbum()).toMatchObject({
      outcome: "not_in_library",
      files_deleted: false,
      errors: [],
      warnings: [],
    });
    expect(writes()).toEqual([]);
  });

  it("refuses an unmonitored album until the artist settles", async () => {
    lidarr.patchAlbum(64, { monitored: false });
    lidarr.rearm(17);
    expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict", recoverable: true }]);
    lidarr.settle(17);
    expect((await removeAlbum()).outcome).toBe("not_in_library");
    expect(writes()).toEqual([]);
  });

  it("checks the artist of a missing album under its claim before reporting absence", async () => {
    lidarr.answerRead("album", () => []);
    lidarr.answerRead("album/lookup", () => [
      {
        title: "Example",
        foreignAlbumId: album,
        artist: { foreignArtistId: artist },
      },
    ]);
    lidarr.rearm(17);
    const held: number[] = [];
    lidarr.onRequest((request) => {
      if (request.route === "artist/17") {
        held.push(context.titleLocks.size);
      }
    });
    expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict", recoverable: true }]);
    expect(held).toEqual([1]);
    lidarr.settle(17);
    expect((await removeAlbum()).outcome).toBe("not_in_library");
    expect(writes()).toEqual([]);
  });

  it.each([true, false])(
    "confirms album absence after a disappearing artist (initially held: %s)",
    async (held) => {
      if (!held) {
        lidarr.answerRead("album", () => []);
        lidarr.answerRead("album/lookup", () => [
          { title: "Example", foreignAlbumId: album, artist: { foreignArtistId: artist } },
        ]);
      }
      lidarr.fail({ method: "GET", route: "artist/17", status: 404, body: {} });
      let confirmed = false;
      lidarr.onRequest(({ route }) => {
        if (route === "artist/17") {
          lidarr.answerRead("album", () => {
            confirmed = true;
            return [];
          });
        }
      });
      expect(await removeAlbum()).toMatchObject({ outcome: "not_in_library", errors: [] });
      expect(confirmed).toBe(true);
      expect(writes()).toEqual([]);
    },
  );

  it("does not infer album absence from an artist 404 alone", async () => {
    lidarr.fail({ method: "GET", route: "artist/17", status: 404, body: {} });
    expect((await removeAlbum()).errors).toMatchObject([{ code: "unexpected_response" }]);
    expect(writes()).toEqual([]);
  });

  it("requests nothing while the artist is still being set up", async () => {
    lidarr.rearm(17);
    expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict", recoverable: true }]);
    expect(writes()).toEqual([]);
    lidarr.settle(17);
    expect((await removeAlbum()).outcome).toBe("removed");
  });

  it("refuses a mismatch between the album's artist and the artist read under the claim", async () => {
    lidarr.answerRead("artist/17", () => ({ id: 17, foreignArtistId: otherAlbum }));
    expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict" }]);
    expect(writes()).toEqual([]);
  });

  it.each([
    [{ id: 404 }],
    [{ id: 0, albumId: 64 }],
    [
      { id: 404, albumId: 64 },
      { id: 404, albumId: 63 },
    ],
  ])("refuses an ambiguous track-file listing %j", async (...rows) => {
    lidarr.answerRead("trackfile", () => rows);
    expect((await removeAlbum()).errors).toMatchObject([{ code: "unexpected_response" }]);
    expect(writes()).toEqual([]);
  });

  it("refuses to echo another instance's configured key through a requested id", async () => {
    const key = album.slice(-12);
    context = createMediaContext({ fetch: globalThis.fetch }, undefined, {
      ...lidarrInstanceEnvironment(lidarr),
      SONARR_URL: "https://example.invalid",
      SONARR_API_KEY: key,
    });
    const failed = await removeAlbum();
    expect(failed.errors).toMatchObject([{ code: "invalid_input" }]);
    expect(JSON.stringify(failed)).not.toContain(key);
    expect(lidarr.requests).toEqual([]);
  });

  it("refuses a configured key even after hidden text and casing have changed", async () => {
    context = createMediaContext({ fetch: globalThis.fetch }, undefined, {
      ...lidarrInstanceEnvironment(lidarr),
      SONARR_URL: "https://example.invalid",
      SONARR_API_KEY: "dead\u200bBEEF",
    });
    const id = "deadbeef-0000-4000-8000-000000000005";
    const failed = await removeTitle(context, { kind: "album", id, deleteFiles: true });
    expect(JSON.stringify(failed)).not.toContain("deadbeef");
    expect(failed.errors).toMatchObject([{ code: "invalid_input" }]);
    expect(lidarr.requests).toEqual([]);
  });

  it("redacts titles that carry the configured key even on a failed removal", async () => {
    lidarr.patchAlbum(64, { title: `Example ${lidarr.apiKey}` });
    lidarr.rearm(17);
    const failed = await removeAlbum();
    expect(JSON.stringify(failed)).not.toContain(lidarr.apiKey);
    lidarr.settle(17);
    const removed = await removeAlbum();
    expect(removed.outcome).toBe("removed");
    expect(JSON.stringify(removed)).not.toContain(lidarr.apiKey);
  });
});

describe("album removal reservations", () => {
  it.each(["gone", "unsettled", "changed album id", "changed artist", "reassigned"])(
    "rechecks the album and settled parent before sending when the record is %s",
    async (change) => {
      let reads = 0;
      lidarr.onRequest(({ route }) => {
        if (route !== "album" || ++reads !== 3) return;
        if (change === "changed artist") lidarr.patchAlbum(64, { artistId: 18 });
        else if (change === "changed album id") lidarr.patchAlbum(64, { id: 98 });
        else if (change === "reassigned") lidarr.patchAlbum(64, { foreignAlbumId: artist });
        else {
          lidarr.answerRead("album", () => []);
          if (change === "unsettled") lidarr.rearm(17);
        }
      });
      const result = await removeAlbum();
      if (change === "gone")
        expect(result).toMatchObject({
          outcome: "not_in_library",
          files_deleted: false,
          errors: [],
        });
      else expect(result.errors).toMatchObject([{ code: "conflict" }]);
      expect(writes()).toEqual([]);
      expect(context.claims.size).toBe(0);
    },
  );

  it.each([500, 503, "lost"] as const)(
    "retains the bulk deletion after %s even if every track is gone",
    async (status) => {
      if (status === "lost") lidarr.loseWriteAnswers(true);
      else {
        lidarr.fail({ method: "DELETE", route: "trackfile/bulk", status, body: {}, times: 1 });
        lidarr.onRequest(({ method }) => {
          if (method === "DELETE") lidarr.answerRead("trackfile", () => []);
        });
      }
      const result = await removeAlbum();
      expect(result.outcome).toBeUndefined();
      expect(result.files_deleted).toBeUndefined();
      expect(result.errors[0]).toMatchObject({
        recoverable: false,
        remediation: expect.stringMatching(/operator.*verify.*restart/i),
      });
      expect(result.warnings[0]).toMatch(/deletion may still/i);
      expect(monitored()).toBe(true);
      expect((await removeAlbum()).errors[0]).toMatchObject({
        code: "conflict",
        recoverable: false,
      });
      expect(context.claims.size).toBe(1);
      expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
    },
  );

  it.each([500, 503, "lost"] as const)(
    "retains an unanswered unmonitor after %s despite matching state",
    async (status) => {
      if (status === "lost") {
        lidarr.onRequest(({ method }) => {
          if (method === "PUT") lidarr.loseWriteAnswers(true);
        });
      } else {
        lidarr.fail({ method: "PUT", route: "album/monitor", status, body: {}, times: 1 });
        lidarr.onRequest(({ method }) => {
          if (method === "PUT") lidarr.patchAlbum(64, { monitored: false });
        });
      }
      const result = await removeAlbum();
      expect(monitored()).toBe(false);
      expect(result.files_deleted).toBe(true);
      expect(result.errors[0]?.code).toBe("partial_failure");
      for (const error of result.errors) {
        expect(error).toMatchObject({
          recoverable: false,
          remediation: expect.stringMatching(/operator.*verify.*restart/i),
        });
      }
      expect(result.warnings[0]).toMatch(/monitoring may still/i);
      const row = lidarr.albums().find((row) => row.id === 64);
      lidarr.queueAlbumCandidates([
        [{ ...row, artist: lidarr.artists().find((row) => row.id === 17) }],
      ]);
      const add = await addTitle(context, { kind: "album", id: album });
      for (const retry of [add, await removeAlbum(false)]) {
        expect(retry.errors[0]).toMatchObject({
          code: "conflict",
          recoverable: false,
          remediation: expect.stringMatching(/operator.*verify.*restart/i),
        });
      }
      expect(context.claims.size).toBe(1);
      expect(writes()).toMatchObject([{ route: "trackfile/bulk" }, { route: "album/monitor" }]);
    },
  );
});
