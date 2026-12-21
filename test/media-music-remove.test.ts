import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MediaDefaults } from "../src/config/environment.js";
import { UpstreamError } from "../src/http/errors.js";
import { addingParents } from "../src/state/title-locks.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { addTitle } from "../src/tools/media/add.js";
import type { MediaContext } from "../src/tools/media/context.js";
import { mediaToolDefinitions } from "../src/tools/media/definitions.js";
import { removeTitle } from "../src/tools/media/remove.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext, removeArtist } from "./support/media.js";

// Recorded artist 17 and its albums 63 and 64 in Lidarr 3.1.6.5079.
// The kinds are served internally until their public schemas are widened.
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
    expect(result.errors).toMatchObject([{ code: "conflict", recoverable: true }]);
    expect(result.outcome).toBeUndefined();
    expect(
      lidarr.requests
        .filter((request) => request.route === "artist")
        .map((request) => request.query),
    ).toEqual([{}, { mbId: previous }]);
    expect(writes()).toEqual([]);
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

  it("warns about folder reuse in the remediation and summary after an unresolved timeout", async () => {
    const client = context.registry.adapter("lidarr")?.client;
    if (!client) throw new Error("Expected the artist source");
    client.delete = async (path) => {
      throw new UpstreamError("timeout", { application: "lidarr", operation: path });
    };
    const result = await removeArtist(context, artist, true);
    expect(result.errors).toMatchObject([{ code: "timeout" }]);
    const advice = result.errors[0]?.remediation;
    expect(advice).toMatch(
      /background.*Wait for folder deletion.*re-adding this artist or reusing the folder/u,
    );
    expect(advice).not.toContain("Retry once");
    expect(definition?.summarize(result)).toContain(advice);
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
        () => (kind === "album" ? addOther() : addTitle(context, { kind: "artist", id: artist })),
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
});
