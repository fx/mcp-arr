import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MediaDefaults } from "../src/config/environment.js";
import { createDownloadClaims, folderTarget } from "../src/state/download-claims.js";
import { addingParents } from "../src/state/title-locks.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import { addTitle } from "../src/tools/media/add.js";
import type { MediaContext } from "../src/tools/media/context.js";
import { mediaToolDefinitions } from "../src/tools/media/definitions.js";
import { reserveImportTarget } from "../src/tools/media/downloads.js";
import { removeTitle } from "../src/tools/media/remove.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext } from "./support/media.js";
import { createTestToolContext } from "./support/tool-context.js";

// Recorded artist 17 and its albums 63 and 64 in Lidarr 3.1.6.5079.
// The kinds are served internally until their public schemas are widened.
const artist = "00000000-0000-4000-8000-000000000083";
const otherAlbum = "00000000-0000-4000-8000-000000000001";
const album = "00000000-0000-4000-8000-000000000005";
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

function removeAlbum(deleteFiles = true) {
  return removeTitle(context, { kind: "album", id: album, deleteFiles });
}

const retryDeletion = "Retry the removal to delete any remaining files before stopping monitoring.";
const incompleteDeletion = {
  code: "partial_failure",
  message: "Some or all requested files are gone. This call did not stop monitoring.",
  remediation: retryDeletion,
};

function expectNoFilesDeleted(result: Awaited<ReturnType<typeof removeAlbum>>) {
  expect(result).toMatchObject({ outcome: "removed", files_deleted: false, errors: [] });
  const tool = mediaToolDefinitions.find((tool) => tool.name === "media_remove");
  expect(tool?.summarize(result)).toBe(`media_remove: removed album ${album}, no files deleted`);
}

function writes() {
  return lidarr.requests.filter((request) => request.method !== "GET");
}

function files() {
  return lidarr
    .trackFiles()
    .filter((file) => file.albumId === 64)
    .map((file) => file.id);
}

function monitored() {
  return lidarr.albums().find((row) => row.id === 64)?.monitored;
}

describe("artist removal", () => {
  it("never describes a background deletion as files kept or deleted", () => {
    const definition = mediaToolDefinitions.find((tool) => tool.name === "media_remove");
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
    const remove = () => removeTitle(context, { kind: "artist", id: artist, deleteFiles: true });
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

  it("keeps files when deletion is false", async () => {
    const result = await removeTitle(context, { kind: "artist", id: artist, deleteFiles: false });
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
    const result = await removeTitle(context, { kind: "artist", id: artist, deleteFiles: true });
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
    const result = await removeTitle(context, { kind: "artist", id: previous, deleteFiles: true });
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
    const result = await removeTitle(context, { kind: "artist", id: artist, deleteFiles: true });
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
      const result = await removeTitle(context, { kind: "artist", id: artist, deleteFiles: true });
      expect(result.errors).toHaveLength(1);
      expect(result.outcome).toBeUndefined();
      expect(result.files_deleted).toBeUndefined();
      expect(result.warnings[0]).toMatch(
        /may.*background.*Wait for folder deletion.*reusing the folder/u,
      );
      expect(context.claims.size).toBe(0);
    },
  );

  it("refuses a library record that names no MusicBrainz id", async () => {
    lidarr.answerRead("artist", () => [{ id: 17, artistName: "Example" }]);
    const result = await removeTitle(context, { kind: "artist", id: artist, deleteFiles: true });
    expect(result.errors).toMatchObject([{ code: "unexpected_response" }]);
    expect(writes()).toEqual([]);
  });
});

describe("album removal", () => {
  it.each([
    "artist identity",
    "artist id",
    "album identity",
    "album id",
    "album parent",
    "parent setup",
  ])("rechecks the %s after a pending import finishes", async (change) => {
    const owner = "lidarr\u0000id:busy";
    context.claims.tryClaim(owner);
    context.claims.tryClaimTargets(owner, ["lidarr\u0000album:64"], folderTarget("lidarr", 17));
    context.claims.markPending(owner, {
      application: "lidarr",
      action: "import",
      kind: "album",
      mediaId: 17,
      commandId: "77",
      attemptedAt: 0,
      unitIds: [64],
    });
    lidarr.replaceCommands([{ id: 77, name: "ManualImport", status: "completed" }]);
    const parent = lidarr.artists().find((row) => row.id === 17);
    if (!parent) throw new Error("Expected an artist");
    // A metadata refresh or an external writer changes the target during the wait.
    lidarr.onRequest(({ route }) => {
      if (route !== "command/77") return;
      if (change === "artist identity") parent.foreignArtistId = otherAlbum;
      if (change === "artist id") parent.id = 99;
      if (change === "album identity") lidarr.patchAlbum(64, { foreignAlbumId: artist });
      if (change === "album id") lidarr.patchAlbum(64, { id: 99 });
      if (change === "album parent") lidarr.patchAlbum(64, { artistId: 18 });
      if (change === "parent setup") lidarr.rearm(17);
    });
    const result = change.startsWith("artist")
      ? await removeTitle(context, { kind: "artist", id: artist, deleteFiles: true })
      : await removeAlbum();
    expect(result.errors).toMatchObject([{ code: "conflict" }]);
    expect(writes()).toEqual([]);
    expect(context.claims.size).toBe(0);
  });

  it.each(["DELETE", "PUT"])(
    "guards an unchanged album after a lost %s until the original write settles",
    async (method) => {
      // A queued request outlives its connection. Deliver it after the first
      // confirmation and retry instead of assuming the transport stopped it.
      let deliver: (() => Promise<Response>) | undefined;
      context = createMediaContext(
        {
          fetch: async (input, init) => {
            if (init.method === method && !deliver) {
              deliver = () => fetch(input, init);
              throw new Error("answer lost");
            }
            return fetch(input, init);
          },
        },
        context.defaults,
        lidarrInstanceEnvironment(lidarr),
        {
          claims: state.downloadClaims,
          clock: state.clock,
          titleLocks: state.titleLocks,
        },
      );
      const deleting = method === "DELETE";
      const failed = await removeAlbum(deleting);
      expect(failed.errors).toHaveLength(1);
      expect(failed.warnings[0]).toMatch(
        deleting ? /deletion may still.*monitoring/u : /monitoring may still/u,
      );
      expect(context.claims.size).toBe(1);
      const adapter = context.registry.adapter("lidarr");
      if (!adapter || !deliver) throw new Error("Expected an outstanding request");
      const reserve = () =>
        reserveImportTarget(context, adapter, "lidarr\u0000album:64", folderTarget("lidarr", 17));
      expect(await reserve()).toBeUndefined();
      expect((await removeAlbum(deleting)).errors).toMatchObject([{ code: "conflict" }]);
      const row = lidarr.albums().find((row) => row.id === 64);
      lidarr.queueAlbumCandidates([
        [{ ...row, artist: lidarr.artists().find((row) => row.id === 17) }],
      ]);
      const add = () => addTitle(context, { kind: "album", id: album });
      expect((await add()).errors).toMatchObject([{ code: "conflict" }]);
      expect(writes()).toEqual([]);
      await deliver();
      lidarr.fail({ method: "GET", route: "album", status: 500, body: {}, times: 1 });
      expect(await reserve()).toBeUndefined();
      // Another record with the same metadata id is not proof of completion.
      lidarr.patchAlbum(64, { id: 88 });
      expect(await reserve()).toBeUndefined();
      lidarr.patchAlbum(88, { id: 64 });
      if (deleting) {
        const next = await reserve();
        if (!next) throw new Error("Expected import to be available");
        context.claims.release(next);
        expectNoFilesDeleted(await removeAlbum());
      } else {
        expect((await add()).outcome).toBe("added");
        expect(monitored()).toBe(true);
      }
      expect(context.claims.size).toBe(0);
    },
  );

  it.each(["before", "after"])("checks the artist again %s bulk deletion", async (when) => {
    let reads = 0;
    lidarr.onRequest(({ route }) => {
      if (route === "trackfile" && ++reads === (when === "before" ? 1 : 2)) lidarr.rearm(17);
    });
    const result = await removeAlbum();
    expect(result.errors.map(({ code }) => code)).toEqual(
      when === "before" ? ["conflict"] : ["partial_failure", "conflict"],
    );
    expect(writes().map(({ route }) => route)).toEqual(when === "before" ? [] : ["trackfile/bulk"]);
    expect(monitored()).toBe(true);
    expect(context.claims.size).toBe(0);
  });

  it("keeps a lost deletion guarded if the album moved before confirmation", async () => {
    lidarr.loseWriteAnswers(true);
    lidarr.onRequest(({ method }) => {
      if (method === "DELETE") lidarr.patchAlbum(64, { artistId: 18 });
    });
    const result = await removeAlbum();
    expect(result.warnings[0]).toMatch(/deletion may still/u);
    expect(context.claims.size).toBe(1);
    expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict" }]);
    lidarr.patchAlbum(64, { artistId: 17 });
    expectNoFilesDeleted(await removeAlbum());
    expect(context.claims.size).toBe(0);
  });

  it.each([502, 504])(
    "does not treat a gateway %s as a reply from the album monitor",
    async (status) => {
      // The gateway answers before the application applies the write.
      lidarr.fail({ method: "PUT", route: "album/monitor", status, body: {}, times: 1 });
      const result = await removeAlbum();
      expect(result.files_deleted).toBe(true);
      expect(result.warnings[0]).toMatch(/monitoring may still/u);
      expect(context.claims.size).toBe(1);
      expect((await removeAlbum()).errors).toMatchObject([{ code: "conflict" }]);
      lidarr.patchAlbum(64, { monitored: false });
      expect((await removeAlbum()).outcome).toBe("not_in_library");
      expect(context.claims.size).toBe(0);
    },
  );

  it.each(["free", "held", "full"])(
    "refreshes only necessary commands for a %s target map",
    async (status) => {
      if (status === "full") context = { ...context, claims: createDownloadClaims(1) };
      lidarr.replaceCommands([]);
      if (status === "held") {
        const active = "lidarr\u0000active";
        context.claims.tryClaim(active);
        context.claims.tryClaimTargets(active, ["lidarr\u0000album:64"]);
        context.claims.markPending(active, {
          application: "lidarr",
          action: "import",
          kind: "album",
          mediaId: 17,
          commandId: "998",
          attemptedAt: 0,
          unitIds: [2],
        });
      }
      const owner = "lidarr\u0000unrelated";
      expect(context.claims.tryClaim(owner)).toBe("claimed");
      context.claims.markPending(owner, {
        application: "lidarr",
        action: "import",
        kind: "album",
        mediaId: 18,
        commandId: "999",
        attemptedAt: 0,
        unitIds: [1],
      });
      expect((await removeAlbum()).outcome).toBe("removed");
      expect(lidarr.requests.some(({ route }) => route === "command/999")).toBe(status === "full");
      expect(lidarr.requests.some(({ route }) => route === "command/998")).toBe(status === "held");
      expect(context.claims.size).toBe(status === "full" ? 0 : 1);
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
      status: 500,
      body: { message: lidarr.apiKey },
      times: 1,
    });
    const failed = await removeAlbum();
    expect(failed.errors).toMatchObject([{ code: "unexpected_response" }]);
    expect(JSON.stringify(failed)).not.toContain(lidarr.apiKey);
    expect(failed.outcome).toBeUndefined();
    expect(monitored()).toBe(true);
    lidarr.failBulkDeletionAfter(3);
    const partial = await removeAlbum();
    expect(partial.errors).toMatchObject([incompleteDeletion]);
    expect(partial.files_deleted).toBeUndefined();
    expect(monitored()).toBe(true);
    expect(files()).toEqual([407, 408, 409, 410]);
    expect(await removeAlbum()).toMatchObject({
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

  it("keeps monitoring when a bulk delete answer is lost, then finishes without a second deletion", async () => {
    lidarr.loseWriteAnswers(true);
    const failed = await removeAlbum();
    expect(failed.errors).toMatchObject([incompleteDeletion]);
    expect(monitored()).toBe(true);
    expect(files()).toEqual([]);
    // The unmonitoring answer is lost too, but the library confirms that write.
    expectNoFilesDeleted(await removeAlbum());
    expect(writes()).toMatchObject([{ route: "trackfile/bulk" }, { route: "album/monitor" }]);
  });

  it("reports confirmed deletion when unmonitoring fails and retries only the monitoring", async () => {
    lidarr.fail({ method: "PUT", route: "album/monitor", status: 500, body: {}, times: 1 });
    expect(await removeAlbum()).toMatchObject({
      files_deleted: true,
      errors: [
        { code: "partial_failure", remediation: retryDeletion },
        { code: "unexpected_response" },
      ],
    });
    expect(monitored()).toBe(true);
    expect(files()).toEqual([]);
    expectNoFilesDeleted(await removeAlbum());
    expect(writes()).toMatchObject([
      { route: "trackfile/bulk" },
      { route: "album/monitor" },
      { route: "album/monitor" },
    ]);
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
    expect(failed.errors[0]?.code).toBe("partial_failure");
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

  it("does not report a removal the monitoring write left unapplied", async () => {
    lidarr.monitorOnly([]);
    const failed = await removeAlbum(false);
    expect(failed.outcome).toBeUndefined();
    expect(failed.errors).toMatchObject([{ code: "unexpected_response" }]);
  });

  it.each([true, false])(
    "leaves an album monitored when files arrive after a listing (initially empty: %s)",
    async (empty) => {
      // Simulate an import racing the removal. One or more of the recorded
      // files appear only after the first listing has been answered.
      let reads = 0;
      lidarr.answerRead("trackfile", () => {
        const current = lidarr.trackFiles().filter((row) => row.albumId === 64);
        return ++reads === 1 ? (empty ? [] : current.slice(0, -1)) : current;
      });
      const failed = await removeAlbum();
      expect(failed.outcome).toBeUndefined();
      expect(failed.files_deleted).toBeUndefined();
      expect(failed.errors).toMatchObject([
        { code: empty ? "conflict" : "partial_failure", recoverable: true },
      ]);
      expect(monitored()).toBe(true);
      expect(writes().map((request) => request.route)).toEqual(empty ? [] : ["trackfile/bulk"]);
      const remaining = files();
      expect(remaining).toHaveLength(empty ? 7 : 1);
      expect(await removeAlbum()).toMatchObject({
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

  it("reports partial failure and leaves monitoring alone when the post-delete listing is unreadable", async () => {
    let reads = 0;
    lidarr.answerRead("trackfile", () => (++reads === 2 ? [{ id: 404 }] : lidarr.trackFiles()));
    const failed = await removeAlbum();
    expect(failed.outcome).toBeUndefined();
    expect(failed.errors[0]).toMatchObject({ ...incompleteDeletion, recoverable: true });
    expect(monitored()).toBe(true);
    expect(files()).toEqual([]);
    expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
    expectNoFilesDeleted(await removeAlbum());
  });

  it("does not claim a deletion when there were no files", async () => {
    lidarr.answerRead("trackfile", () => []);
    expectNoFilesDeleted(await removeAlbum());
    expect(writes()).toMatchObject([{ route: "album/monitor" }]);
  });

  it("matches the album locally if the source ignores the file filter", async () => {
    lidarr.answerRead("trackfile", () => lidarr.trackFiles());
    const others = lidarr.trackFiles().filter((file) => file.albumId !== 64);
    expect(others.length).toBeGreaterThan(0);
    expect((await removeAlbum()).outcome).toBe("removed");
    expect(lidarr.trackFiles()).toEqual(others);
  });

  it("keeps the deletion error when the re-read cannot identify a file", async () => {
    let reads = 0;
    lidarr.answerRead("trackfile", () => (++reads === 1 ? lidarr.trackFiles() : [{ id: 404 }]));
    lidarr.failBulkDeletionAfter(2);
    const result = await removeAlbum();
    expect(result.errors).toMatchObject([{ code: "unexpected_response" }]);
    expect(result.warnings).toEqual([
      expect.stringMatching(/may.*deleted.*did not stop monitoring.*Retry.*remaining files/u),
    ]);
    expect(result.files_deleted).toBeUndefined();
    expect(monitored()).toBe(true);
    expect(writes()).toMatchObject([{ route: "trackfile/bulk" }]);
  });

  it("does not warn about file loss when the bulk deletion was rejected", async () => {
    let reads = 0;
    lidarr.answerRead("trackfile", () => (++reads === 1 ? lidarr.trackFiles() : [{ id: 404 }]));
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
    const hints: string[][] = [];
    state.titleLocks.run = (key, action) => {
      hints.push(addingParents(state.titleLocks, "album", otherAlbum));
      return run(key, action);
    };
    const [, added] = await overlap(
      "artist",
      () =>
        removeTitle(context, {
          kind: "artist",
          id: artist,
          deleteFiles: false,
        }),
      addOther,
    );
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
        () =>
          removeTitle(context, {
            kind: "artist",
            id: artist,
            deleteFiles: true,
          }),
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
      return removeTitle(context, { kind: "artist", id: artist, deleteFiles: true }).then(
        (result) => {
          outcome = result.outcome;
        },
      );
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
      () =>
        removeTitle(context, {
          kind: "artist",
          id: artist,
          deleteFiles: true,
        }),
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
      () => removeTitle(context, { kind: "artist", id: artist, deleteFiles: false }),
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

  it("releases the parent hint when a claimed add's second lookup fails", async () => {
    const id = "00000000-0000-4000-8000-000000000004";
    const parent = "00000000-0000-4000-8000-000000000006";
    const observed: string[][] = [];
    lidarr.onRequest((request) => {
      if (request.route !== "album/lookup") return;
      observed.push(addingParents(context.titleLocks, "album", id));
      if (observed.length === 2) {
        lidarr.fail({
          method: "GET",
          route: "album/lookup",
          status: 503,
          body: { message: "LidarrAPI down" },
        });
      }
    });
    const failed = await addTitle(context, { kind: "album", id });
    expect(failed.errors).toMatchObject([{ code: "metadata_unavailable" }]);
    expect(observed).toEqual([[], [parent]]);
    expect(addingParents(context.titleLocks, "album", id)).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it("reads the new state left by an arr artist deletion too", async () => {
    alignCandidate();
    const arr = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr), state });
    const query = findToolDefinition("arr_library_query") as ToolDefinition;
    const change = findToolDefinition("arr_library_change") as ToolDefinition;
    const listed = await query.handle(
      arr,
      query.inputSchema.parse({ view: "artists", applications: ["lidarr"] }),
    );
    const item = (
      listed.applications[0]?.data as { items: { id: string; reference: string }[] }
    ).items.find((row) => row.id === "17");
    const [deleted, added] = await overlap(
      "artist/17",
      () =>
        change.handle(
          arr,
          change.inputSchema.parse({
            intent: "delete_media",
            mode: "apply",
            items: [item?.reference],
            deleteFiles: false,
            addImportListExclusion: false,
          }),
        ),
      addOther,
    );
    expect(deleted.status).toBe("ok");
    expect(added.outcome).toBe("added");
    expect(writes()).toMatchObject([
      { route: "artist/17" },
      { route: "album", body: { artist: { addOptions: { albumsToMonitor: [otherAlbum] } } } },
    ]);
  });
});
