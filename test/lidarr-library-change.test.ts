import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAlbumTitles } from "../src/adapters/library/titles.js";
import type { MediaDefaults } from "../src/config/environment.js";
import { UpstreamError } from "../src/http/errors.js";
import { createManualClock } from "../src/state/clock.js";
import { folderTarget } from "../src/state/download-claims.js";
import { referenceLifetimes } from "../src/state/references.js";
import {
  addingParents,
  type TitleLocks,
  titleLockKey,
  withTitleWrite,
} from "../src/state/title-locks.js";
import { createWorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { addTitle } from "../src/tools/media/add.js";
import {
  refreshPending,
  removalMayStillRun,
  reserveAlbumRemoval,
  reserveImportTarget,
  sourceBarriers,
} from "../src/tools/media/downloads.js";
import { removeTitle } from "../src/tools/media/remove.js";
import { searchAgain } from "../src/tools/media/search-again.js";
import { readStatus } from "../src/tools/media/status.js";
import type { ToolResult } from "../src/tools/results.js";
import { unknownOutcomeAdvice } from "../src/tools/unknown-outcome.js";
import { fixturePathFor, loadFixture } from "./support/fixtures.js";
import {
  type LidarrInstance,
  type LidarrRequest,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext, removeArtist } from "./support/media.js";
import { createTestToolContext, fixtureRoot } from "./support/tool-context.js";

/**
 * `arr_library_change` writing to the records of a Lidarr that holds a library
 * and changes it.
 *
 * Every write here reaches a loopback double, never a live instance, and every
 * reference is obtained the way a caller obtains one: from `arr_library_query`.
 * The double starts with the recorded Lidarr 3.1.6.5079 library and applies
 * the writes it accepts, so a test can assert both what was sent and what the
 * library holds afterwards.
 *
 * Three states no recorded instance held are built here from recorded records
 * and named where they are built: an artist whose add options are still
 * pending, a rename preview that proposes something, and an artist outside
 * the root folder it is moved to.
 */

const changeTool = findToolDefinition("arr_library_change") as ToolDefinition;
const queryTool = findToolDefinition("arr_library_query") as ToolDefinition;
const observeTool = findToolDefinition("arr_config_observe") as ToolDefinition;

/** The recorded artist whose files span two albums, and those albums. */
const recordedArtist = "17";
const albumOne = 63;
const albumTwo = 64;

/** Recorded album candidates the library does not hold, by MusicBrainz id. */
const newAlbum = "00000000-0000-4000-8000-000000000004";
const newAlbumArtist = "00000000-0000-4000-8000-000000000006";
const otherNewAlbum = "00000000-0000-4000-8000-000000000007";

/** A recorded artist candidate the library does not hold. */
const newArtist = "00000000-0000-4000-8000-000000000002";

let lidarr: LidarrInstance;
let context: ToolContext;

beforeEach(async () => {
  lidarr = await startLidarrInstance();
  context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
});

afterEach(async () => {
  await lidarr.close();
});

function mediaContext() {
  return {
    ...createMediaContext(
      { fetch: globalThis.fetch },
      {
        movie: {},
        series: {},
        artist: { qualityProfile: "Any" },
        album: { qualityProfile: "Any" },
      } as MediaDefaults,
      lidarrInstanceEnvironment(lidarr),
    ),
    titleLocks: context.state.titleLocks,
    claims: context.state.downloadClaims,
  };
}

async function call(
  definition: ToolDefinition,
  args: Record<string, unknown>,
  on: ToolContext = context,
): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(on, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

function change(args: Record<string, unknown>, on?: ToolContext): Promise<ToolResult<unknown>> {
  return call(changeTool, args, on);
}

function outcome(result: ToolResult<unknown>) {
  const [only, ...rest] = result.applications;
  if (only === undefined || rest.length > 0) {
    throw new Error("Expected exactly one outcome");
  }
  return only;
}

interface Published {
  readonly reference: string;
  readonly id?: string;
  readonly rootFolder?: { readonly reference: string };
  readonly qualityProfile?: { readonly reference: string };
  readonly lidarr?: { readonly kind?: string; readonly metadataProfile?: { reference: string } };
}

async function view(args: Record<string, unknown>): Promise<readonly Published[]> {
  const result = await call(queryTool, { ...args, applications: ["lidarr"] });
  const data = outcome(result).data as { items?: Published[] } | undefined;
  if (data?.items === undefined) {
    throw new Error(`No items for ${JSON.stringify(args)}`);
  }
  return data.items;
}

async function artistRecord(id = recordedArtist): Promise<Published> {
  const found = (await view({ view: "artists", detail: "full" })).find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`No recorded artist ${id}`);
  }
  return found;
}

async function albumRecord(id: number, artist?: string): Promise<Published> {
  const parent = artist ?? (await artistRecord()).reference;
  const found = (await view({ view: "albums", artist: parent })).find(
    (item) => item.id === String(id),
  );
  if (found === undefined) {
    throw new Error(`No recorded album ${id}`);
  }
  return found;
}

/** The configuration a recorded artist names, as references a caller would pass back. */
async function configuration() {
  const artist = await artistRecord();
  const metadataProfile = artist.lidarr?.metadataProfile?.reference;
  if (
    artist.rootFolder === undefined ||
    artist.qualityProfile === undefined ||
    metadataProfile === undefined
  ) {
    throw new Error("The recorded artist publishes no configuration references");
  }
  return {
    rootFolder: artist.rootFolder.reference,
    qualityProfile: artist.qualityProfile.reference,
    metadataProfile,
  };
}

/** The recorded artist as the library holds it. */
function heldArtist(): Record<string, unknown> {
  const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
  if (held === undefined) {
    throw new Error("Expected the recorded artist");
  }
  return held;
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

function bodyOf(request: LidarrRequest | undefined): Record<string, unknown> {
  if (request === undefined || typeof request.body !== "object" || request.body === null) {
    throw new Error("Expected a request with a body");
  }
  return request.body as Record<string, unknown>;
}

function summaries(result: ToolResult<unknown>): readonly string[] {
  return (result.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
}

/** Everything a plan says: its effects and its warnings. */
function disclosure(result: ToolResult<unknown>): string {
  return [...summaries(result), ...outcome(result).warnings].join("\n");
}

function errorCode(result: ToolResult<unknown>): string | undefined {
  return outcome(result).error?.code;
}

/** The reference a lookup by MusicBrainz id answers for a candidate of one kind. */
async function candidate(musicBrainzId: string, kind: "artist" | "album"): Promise<string> {
  const found = (await view({ view: "lookup", term: `lidarr:${musicBrainzId}` })).find(
    (item) => item.lidarr?.kind === kind,
  );
  if (found?.reference === undefined) {
    throw new Error(`No ${kind} candidate ${musicBrainzId}`);
  }
  return found.reference;
}

async function addArgs(
  musicBrainzId: string,
  kind: "artist" | "album",
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return {
    intent: "add_media",
    mode: "apply",
    application: "lidarr",
    lookup: await candidate(musicBrainzId, kind),
    ...(await configuration()),
    monitor: "all",
    searchOnAdd: false,
    ...extra,
  };
}

async function recordedAlbumCandidates(): Promise<Record<string, unknown>[]> {
  return (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup"))).body as Record<
    string,
    unknown
  >[];
}

/**
 * The recorded album candidates, with `edit` applied to the one of `album`,
 * and without any other candidate naming the id the edited one now does.
 */
async function editAlbumCandidate(
  album: string,
  edit: (record: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const recorded = await recordedAlbumCandidates();
  const edited = edit(recorded.find((record) => record.foreignAlbumId === album) ?? {});
  const id = String(edited.foreignAlbumId).trim();
  lidarr.queueAlbumCandidates([
    [
      ...recorded.filter(
        (record) => record.foreignAlbumId !== album && String(record.foreignAlbumId) !== id,
      ),
      edited,
    ],
  ]);
}

/** Two recorded album candidates made to name one new artist: an unobserved state. */
async function twoAlbumsOfOneNewArtist(): Promise<void> {
  const first = (await recordedAlbumCandidates()).find(
    (record) => record.foreignAlbumId === newAlbum,
  );
  await editAlbumCandidate(otherNewAlbum, (record) => ({ ...record, artist: first?.artist }));
}

/** The library's artists stored under this MusicBrainz id. */
function artistsBy(musicBrainzId: string): readonly Record<string, unknown>[] {
  return lidarr.artists().filter((artist) => artist.foreignArtistId === musicBrainzId);
}

/** The library's one artist stored under this MusicBrainz id. */
function heldBy(musicBrainzId: string): Record<string, unknown> {
  const [artist, ...more] = artistsBy(musicBrainzId);
  if (artist === undefined || more.length > 0) {
    throw new Error(`The library holds no single artist ${musicBrainzId}`);
  }
  return artist;
}

describe("the settled-artist guard", () => {
  /** The recorded artist with add options put back on it: an unobserved state. */
  function pending(): void {
    lidarr.rearm(Number(recordedArtist));
  }

  it("refuses monitoring and edits while the artist's add options are pending, and writes nothing", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const { qualityProfile } = await configuration();
    pending();
    const before = lidarr.requests.length;

    const writesAttempted = [
      { intent: "set_monitoring", mode: "apply", items: [album.reference], monitored: false },
      { intent: "set_monitoring", mode: "apply", items: [artist.reference], monitored: false },
      {
        intent: "edit_media",
        mode: "apply",
        items: [artist.reference],
        changes: { qualityProfile },
      },
    ];
    for (const args of writesAttempted) {
      const result = await change(args);
      expect(result.status, String(args.intent)).toBe("error");
      // The whole call is refused, not one item of it.
      expect(errorCode(result), String(args.intent)).toBe("conflict");
      expect(outcome(result).error?.recoverable, String(args.intent)).toBe(true);
      expect(outcome(result).error?.remediation, String(args.intent)).toContain("retry");
      expect(result.applications[0]?.items, String(args.intent)).toBeUndefined();
    }
    expect(writesSince(before)).toEqual([]);

    lidarr.settle(Number(recordedArtist));
    for (const args of writesAttempted) {
      expect((await change(args)).status, String(args.intent)).toBe("ok");
    }
    for (const write of writesSince(before)) {
      expect(JSON.stringify(write.body ?? {}), write.route).not.toContain("addOptions");
    }
  });

  it("decides on the artist's add options alone, whatever its refresh command is doing", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const args = {
      intent: "set_monitoring",
      mode: "plan",
      items: [album.reference],
      monitored: false,
    };
    // The artist's refresh in each state a running instance moves it through,
    // written over a recorded command record: an unobserved state.
    const refresh = (status: string) => ({
      id: 95_000,
      name: "RefreshArtist",
      commandName: "Refresh Artist",
      body: { artistId: Number(recordedArtist) },
      status,
      result: status === "failed" ? "unsuccessful" : "unknown",
      trigger: "manual",
    });

    for (const status of ["queued", "started", "failed"]) {
      lidarr.replaceCommands([refresh(status)]);
      pending();
      expect(errorCode(await change(args)), `pending, ${status}`).toBe("conflict");
      lidarr.settle(Number(recordedArtist));
      expect((await change(args)).status, `settled, ${status}`).toBe("ok");
    }
  });

  it("refuses to record a plan for a monitoring change or an edit while the artist is pending", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const other = await artistRecord("1");
    const { qualityProfile } = await configuration();
    pending();
    const before = lidarr.requests.length;

    const plans: Record<string, unknown>[] = [
      // A settled artist beside the pending one does not let the call through.
      {
        intent: "set_monitoring",
        mode: "plan",
        items: [other.reference, album.reference],
        monitored: false,
      },
      { intent: "set_monitoring", mode: "plan", items: [artist.reference], monitored: false },
      {
        intent: "edit_media",
        mode: "plan",
        items: [other.reference, artist.reference],
        changes: { qualityProfile },
      },
    ];
    for (const args of plans) {
      const result = await change(args);
      const label = `${String(args.intent)} ${JSON.stringify(args.items)}`;
      expect(errorCode(result), label).toBe("conflict");
      expect(result.mutation?.plan, label).toBeUndefined();
    }
    expect(writesSince(before)).toEqual([]);
  });

  it("puts the settled artist in the read set and refuses at apply a plan made before it was pending again", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    for (const args of [
      { intent: "set_monitoring", mode: "plan", items: [album.reference], monitored: false },
      {
        intent: "edit_media",
        mode: "plan",
        items: [artist.reference],
        changes: { monitored: false },
      },
    ]) {
      lidarr.settle(Number(recordedArtist));
      const planned = await change(args);
      expect(planned.status, args.intent).toBe("ok");
      expect(
        planned.mutation?.readSet?.map((entry) => entry.key),
        args.intent,
      ).toContain(`settled:artist:${recordedArtist}`);
      pending();
      const before = lidarr.requests.length;

      const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

      expect(applied.status, args.intent).toBe("error");
      expect(errorCode(applied), args.intent).toBe("conflict");
      expect(writesSince(before), args.intent).toEqual([]);
    }
  });

  it("reads an artist once per read of a selection of its albums, never once per album", async () => {
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);
    const args = {
      intent: "set_monitoring",
      items: [one.reference, two.reference],
      monitored: false,
    };
    const artistReads = (from: number) =>
      lidarr.requests
        .slice(from)
        .filter(
          (request) => request.method === "GET" && request.route === `artist/${recordedArtist}`,
        );

    const beforePlan = lidarr.requests.length;
    expect((await change({ ...args, mode: "plan" })).status).toBe("ok");
    expect(artistReads(beforePlan)).toHaveLength(1);

    const before = lidarr.requests.length;
    expect((await change({ ...args, mode: "apply" })).status).toBe("ok");
    // Once to find the artist's claim, and once under it by the guard.
    expect(artistReads(before)).toHaveLength(2);
  });
});

describe("unanswered album removals", () => {
  const advice = /removal.*operator.*verify.*before restarting/i;
  function heldAlbum() {
    const row = lidarr.albums().find(({ id }) => id === albumTwo);
    return {
      metadataId: String(row?.foreignAlbumId),
      album: { id: albumTwo, parent: { id: 17, externalId: String(heldArtist().foreignArtistId) } },
    };
  }

  function sharedContext() {
    return { ...mediaContext(), claims: context.state.downloadClaims, clock: context.state.clock };
  }

  function adapter() {
    const instance = context.registry.adapter("lidarr");
    if (!instance) throw new Error("Expected adapter");
    return instance;
  }

  async function reserve(files = true) {
    const { metadataId, album } = heldAlbum();
    const held = await reserveAlbumRemoval(sharedContext(), adapter(), metadataId, album, files);
    if (!held.ok) throw new Error("Expected album reservation");
    return held;
  }

  async function holdFiles(ids: readonly number[], folder: unknown = heldArtist().path) {
    const { metadataId, album } = heldAlbum();
    const held = await reserve();
    held.retain({
      artistKey: titleLockKey("artist", album.parent.externalId),
      artistId: album.parent.id,
      folder,
      albumKey: titleLockKey("album", metadataId),
      albumId: album.id,
      filePaths: lidarr
        .trackFiles()
        .filter((f) => ids.includes(Number(f.id)))
        .map((f) => f.path),
    });
    held.release();
  }

  it.each([404, 408, 500, 502, 503, 504])("treats a gateway %s as uncertain", (status) => {
    const details = { application: "lidarr" as const, status };
    expect(removalMayStillRun(new UpstreamError("unexpected-response", details))).toBe(true);
  });

  it("distinguishes refused writes from lost replies", () => {
    const details = { application: "lidarr" as const };
    expect(removalMayStillRun(new UpstreamError("validation", { ...details, status: 409 }))).toBe(
      false,
    );
    expect(removalMayStillRun(new UpstreamError("timeout", details))).toBe(true);
    expect(removalMayStillRun(new UpstreamError("unavailable", details))).toBe(true);
    expect(removalMayStillRun(new Error())).toBe(true);
  });

  it("keeps blocking both monitoring values even when another PUT unmonitored the album", async () => {
    const { downloadClaims: claims } = context.state;
    const { metadataId } = heldAlbum();
    let deliver!: () => Promise<Response>;
    const media = sharedContext();
    const delayed = createMediaContext(
      {
        fetch: async (input, init) => {
          if (init.method !== "PUT") return fetch(input, init);
          deliver = () => fetch(input, init);
          return new Response("{}", { status: 503 });
        },
      },
      media.defaults,
      lidarrInstanceEnvironment(lidarr),
      {
        claims,
        clock: media.clock,
        titleLocks: media.titleLocks,
      },
    );
    const removal = await removeTitle(delayed, { kind: "album", id: metadataId });
    expect(removal.errors[0]).toMatchObject({
      recoverable: false,
      remediation: expect.stringMatching(advice),
    });
    const ref = await albumRecord(albumTwo);
    const monitor = (monitored: boolean) =>
      change({
        intent: "set_monitoring",
        mode: "apply",
        items: [ref.reference],
        monitored,
      });

    for (const value of [false, true]) {
      const result = await monitor(value);
      expect(outcome(result).items?.[0]?.error).toMatchObject({
        code: "conflict",
        remediation: expect.stringMatching(advice),
      });
    }
    expect(sent("PUT", "album/monitor")).toEqual([]);
    lidarr.patchAlbum(albumTwo, { monitored: false });
    await refreshPending(sharedContext(), adapter());
    expect(outcome(await monitor(true)).items?.[0]?.error).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation: expect.stringMatching(advice),
    });
    expect(sent("PUT", "album/monitor")).toEqual([]);
    expect(claims.size).toBe(1);
    expect((await deliver()).ok).toBe(true);
    await refreshPending(media, adapter());
    expect(claims.size).toBe(1);
  });

  it("checks active local reservations before reporting membership or unchanged monitoring under a new artist", async () => {
    const held = await reserve(false);
    lidarr.patchAlbum(albumTwo, { artistId: 18, foreignAlbumId: newAlbum });
    const artist = lidarr.artists().find((row) => row.id === 18);
    const album = lidarr.albums().find((row) => row.id === albumTwo);
    lidarr.queueAlbumCandidates([[{ ...album, artist }]]);
    const moved = await albumRecord(albumTwo, (await artistRecord("18")).reference);
    const unchanged = () =>
      change({
        intent: "set_monitoring",
        mode: "apply",
        items: [moved.reference],
        monitored: true,
      });
    const add = () => addTitle(sharedContext(), { kind: "album", id: newAlbum });
    expect(outcome(await unchanged()).items?.[0]?.error?.code).toBe("conflict");
    expect((await add()).errors[0]?.code).toBe("conflict");
    held.release();
    expect((await unchanged()).status).toBe("ok");
    expect((await add()).errors).toEqual([]);
    expect(writesSince(0)).toEqual([]);
  });

  it.each([
    "unavailable",
    "malformed",
    "missing",
    "new album id",
    "new artist id",
    "new artist MusicBrainz id",
  ])("retains an unanswered unmonitor despite a library read showing %s", async (state) => {
    const { metadataId } = heldAlbum();
    const ref = await albumRecord(albumTwo);
    const held = await reserve(false);
    held.retain();
    held.release();
    const row = lidarr.albums().find((r) => r.id === albumTwo);
    lidarr.queueAlbumCandidates([[{ ...row, artist: heldArtist() }]]);
    const read = () => readAlbumTitles(adapter().client, { foreignAlbumId: metadataId });
    lidarr.patchAlbum(albumTwo, { monitored: false });
    if (state === "unavailable" || state === "malformed") {
      lidarr.fail({
        method: "GET",
        route: "album",
        status: state === "unavailable" ? 503 : 200,
        body: {},
      });
      await expect(read()).rejects.toThrow();
    } else if (state === "missing") {
      lidarr.answerRead("album", () => []);
      expect(await read()).toEqual([]);
    } else if (state === "new album id") {
      lidarr.answerRead("album", () => [{ ...row, artist: heldArtist(), id: 9001 }]);
      expect(await read()).toMatchObject([{ id: 9001 }]);
    } else if (state === "new artist id") {
      lidarr.patchAlbum(albumTwo, { artistId: 18 });
      expect(await read()).toMatchObject([{ parent: { id: 18 } }]);
    } else {
      heldArtist().foreignArtistId = newArtist;
      expect(await read()).toMatchObject([{ parent: { externalId: newArtist } }]);
    }
    const before = lidarr.requests.length;
    await refreshPending(sharedContext(), adapter());
    expect(lidarr.requests).toHaveLength(before);
    const result = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [ref.reference],
      monitored: true,
    });
    expect(outcome(result).items?.[0]?.error?.code).toBe("conflict");
    expect(
      (await addTitle(sharedContext(), { kind: "album", id: metadataId })).errors[0]?.remediation,
    ).toMatch(advice);
    const imported = await reserveImportTarget(sharedContext(), adapter(), "lidarr\u0000album:64", [
      folderTarget("lidarr", 17),
    ]);
    expect(imported).toMatchObject({
      ok: false,
      error: { remediation: expect.stringMatching(advice) },
    });
    expect(context.state.downloadClaims.size).toBe(1);
    expect(writesSince(0)).toEqual([]);
  });

  it("preserves plan validation and refuses only the held record, even if unchanged", async () => {
    const two = await albumRecord(albumTwo);
    const one = await albumRecord(albumOne);
    lidarr.patchAlbum(albumOne, { monitored: false });
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [one.reference, two.reference],
      monitored: true,
    });
    const held = await reserve();
    held.retain();
    held.release();
    const result = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(outcome(result).items).toMatchObject([
      { status: "ok" },
      { status: "error", error: { remediation: expect.stringMatching(advice) } },
    ]);
    expect(bodyOf(sent("PUT", "album/monitor")[0])).toMatchObject({ albumIds: [albumOne] });
  });

  it.each(["DELETE", "PUT"])(
    "guards album adds and record deletions after a lost %s",
    async (method) => {
      const { metadataId } = heldAlbum();
      const row = lidarr.albums().find((r) => r.id === albumTwo);
      lidarr.queueAlbumCandidates([[{ ...row, artist: heldArtist() }]]);
      const args = await addArgs(metadataId, "album");
      const artist = await artistRecord();
      const record = await albumRecord(albumTwo);
      if (method === "DELETE") await holdFiles([404, 405]);
      else {
        const held = await reserve(false);
        held.retain();
        held.release();
      }
      expect(outcome(await change(args)).error?.remediation).toMatch(advice);
      expect(
        (await addTitle(sharedContext(), { kind: "album", id: metadataId })).errors[0]?.remediation,
      ).toMatch(advice);
      for (const item of [record, artist]) {
        const refused = await change({
          intent: "delete_media",
          mode: "apply",
          items: [item.reference],
          deleteFiles: false,
          addImportListExclusion: false,
        });
        expect(outcome(refused).items?.[0]?.error?.remediation).toMatch(advice);
      }
      expect(writesSince(0)).toEqual([]);
    },
  );

  it("blocks both toolsets from creating an artist at an uncertain destination", async () => {
    await holdFiles([404], null);
    const args = await addArgs(newArtist, "artist");
    expect(outcome(await change(args)).error?.remediation).toMatch(advice);
    expect(
      (await addTitle(sharedContext(), { kind: "artist", id: newArtist, albums: "all" })).errors[0]
        ?.remediation,
    ).toMatch(advice);
    expect(writesSince(0)).toEqual([]);
  });

  it("lets sibling imports proceed once the only uncertainty is a PUT", async () => {
    const barrier = sourceBarriers("lidarr", "import");
    const sibling = () =>
      reserveImportTarget(
        sharedContext(),
        adapter(),
        "lidarr\u0000album:63",
        [folderTarget("lidarr", 17), barrier.shared],
        [],
        barrier.blockedBy,
      );
    const held = await reserve();
    expect((await sibling()).ok).toBe(false);
    held.retain();
    held.release();
    const imported = await sibling();
    if (!imported.ok) throw new Error("Expected sibling reservation");
    context.state.downloadClaims.release(imported.owner);
    expect(context.state.downloadClaims.size).toBe(1);
  });

  async function competingWrite(kind: string) {
    const artist = await artistRecord();
    if (kind === "edit") {
      const { rootFolder } = await configuration();
      heldArtist().path = "/media/example/elsewhere/example-3";
      heldArtist().rootFolderPath = "/media/example/elsewhere";
      return { intent: "edit_media", items: [artist.reference], changes: { rootFolder } };
    }
    if (kind === "artist monitoring") {
      return { intent: "set_monitoring", items: [artist.reference], monitored: false };
    }
    const sibling = await albumRecord(albumOne);
    const files = await view({ view: "track_files", artist: artist.reference });
    const file = lidarr.trackFiles().find(({ id }) => id === 404);
    if (!file) throw new Error("Expected held track");
    // The selected track can move before another command resolves it.
    file.albumId = albumOne;
    if (kind === "file")
      return { intent: "delete_file", files: [files.find((f) => f.id === "404")?.reference] };
    if (kind === "rename") {
      const source = lidarr.trackFiles().find((f) => f.id === 405);
      lidarr.proposeRenames([
        {
          artistId: 17,
          albumId: albumTwo,
          trackNumbers: [1],
          trackFileId: source?.id,
          existingPath: source?.path,
          newPath: file.path,
        },
      ]);
      return { intent: "rename", media: artist.reference };
    }
    const item = kind === "artist" ? artist : sibling;
    return {
      intent: "delete_media",
      items: [item.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    };
  }

  it.each(["file", "album", "artist", "rename", "edit", "artist monitoring"])(
    "blocks %s writes during and after an unanswered bulk deletion",
    async (kind) => {
      const held = await reserve();
      const args = await competingWrite(kind);
      const plan = await change({ ...args, mode: "plan" });
      expect(plan.status).toBe("ok");
      const apply = () => change({ mode: "apply", plan: plan.mutation?.plan });
      const refusal = async () => {
        const result = outcome(await apply());
        return result.items?.[0]?.error ?? result.error;
      };
      expect((await refusal())?.code).toBe("conflict");
      const { metadataId, album } = heldAlbum();
      held.retain({
        artistKey: titleLockKey("artist", album.parent.externalId),
        artistId: 17,
        folder: heldArtist().path,
        albumKey: titleLockKey("album", metadataId),
        albumId: album.id,
        filePaths: [lidarr.trackFiles().find((f) => f.id === 404)?.path],
      });
      held.release();
      expect(await refusal()).toMatchObject({
        code: "conflict",
        recoverable: false,
        remediation: expect.stringMatching(advice),
      });
      expect(writesSince(0)).toEqual([]);
    },
  );

  it.each(["file", "album", "artist", "rename", "edit", "artist monitoring"])(
    "excludes bulk deletion through %s dispatch and releases after the reply",
    async (kind) => {
      const args = await competingWrite(kind);
      const { metadataId, album } = heldAlbum();
      let blocked = false;
      lidarr.onRequest(async ({ method }) => {
        if (method === "GET") return;
        const result = await reserveAlbumRemoval(
          sharedContext(),
          adapter(),
          metadataId,
          album,
          true,
        );
        blocked = !result.ok;
        if (result.ok) result.release();
      });
      expect((await change({ ...args, mode: "apply" })).status).toBe("ok");
      expect(blocked).toBe(true);
      const retry = await reserveAlbumRemoval(sharedContext(), adapter(), metadataId, album, true);
      if (!retry.ok) throw new Error("Expected reservation after dispatch");
      retry.release();
      expect(context.state.downloadClaims.size).toBe(0);
    },
  );

  it.each(["file", "rename"])(
    "releases the %s guard after a stale plan and allows dispatch beside a pending PUT",
    async (kind) => {
      const args = await competingWrite(kind);
      const plan = await change({ ...args, mode: "plan" });
      const file = lidarr.trackFiles().find((row) => row.id === 404);
      if (!file) throw new Error("Expected track file");
      file.path = `${String(file.path)}.new`;
      if (kind === "rename") lidarr.proposeRenames([]);
      const stale = await change({ mode: "apply", plan: plan.mutation?.plan });
      expect(errorCode(stale)).toBe("stale_plan");
      const held = await reserve();
      held.retain();
      held.release();
      const result = await change({ ...(await competingWrite(kind)), mode: "apply" });
      expect(result.status).toBe("ok");
      expect(writesSince(0)).toHaveLength(1);
    },
  );

  it("guards other artists' removals and bulk deletions but allows an independent unmonitor", async () => {
    const sibling = lidarr.albums().find((row) => row.id === albumOne);
    const reserveSibling = (files: boolean) =>
      reserveAlbumRemoval(
        sharedContext(),
        adapter(),
        String(sibling?.foreignAlbumId),
        { ...heldAlbum().album, id: albumOne },
        files,
      );
    const other = lidarr.artists().find((row) => row.id === 18);
    if (!other) throw new Error("Expected second artist");
    await holdFiles([404]);
    expect(
      (await removeArtist(sharedContext(), String(other.foreignArtistId), true)).errors[0]
        ?.remediation,
    ).toMatch(advice);
    expect((await reserveSibling(true)).ok).toBe(false);
    const held = await reserveSibling(false);
    if (!held.ok) throw new Error("Expected independent unmonitor");
    held.retain();
    held.release();
    expect((await reserveSibling(true)).ok).toBe(false);
    expect(writesSince(0)).toEqual([]);
  });

  it("requires verification after a lost bulk DELETE even when the files disappear", async () => {
    await holdFiles([404, 405]);
    const { metadataId, album } = heldAlbum();
    const file = lidarr.trackFiles().find((row) => row.id === 404);
    if (!file) throw new Error("Expected track file");
    file.id = 9001;
    await expect(
      adapter().client.get("trackfile", { trackFileIds: [404, 405] }),
    ).rejects.toMatchObject({ status: 500 });
    lidarr.answerRead("trackfile", () => []);
    await refreshPending(sharedContext(), adapter());
    const retry = await reserveAlbumRemoval(sharedContext(), adapter(), metadataId, album, true);
    expect(retry).toMatchObject({
      ok: false,
      error: { recoverable: false, remediation: expect.stringMatching(advice) },
    });
    expect(sent("GET", "trackfile")).toHaveLength(1);
    expect(context.state.downloadClaims.size).toBe(1);
  });
});

describe("Lidarr monitoring", () => {
  it("sets the albums' monitoring in one request and reports each album from a re-read", async () => {
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);
    const before = lidarr.requests.length;

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference, two.reference],
      monitored: false,
    });

    expect(applied.status).toBe("ok");
    expect(writesSince(before).map((write) => [write.method, write.route, write.body])).toEqual([
      ["PUT", "album/monitor", { albumIds: [albumOne, albumTwo], monitored: false }],
    ]);
    // Read back by naming exactly the albums it changed.
    expect(
      lidarr.requests
        .slice(before)
        .filter((request) => request.method === "GET" && request.route === "album")
        .map((request) => request.query.albumIds),
    ).toEqual([[String(albumOne), String(albumTwo)]]);
    expect(applied.applications[0]?.items?.map((item) => item.status)).toEqual(["ok", "ok"]);
    expect(lidarr.albums().filter((album) => album.monitored === false)).toHaveLength(2);
  });

  it("reports an album the re-read finds unchanged as failed, beside the one that changed", async () => {
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);
    // An instance that takes the request naming both albums and changes only
    // the first: an unobserved state.
    lidarr.monitorOnly([albumOne]);

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference, two.reference],
      monitored: false,
    });

    expect(bodyOf(sent("PUT", "album/monitor")[0])).toEqual({
      albumIds: [albumOne, albumTwo],
      monitored: false,
    });
    expect(applied.applications[0]?.items?.map((item) => item.status)).toEqual(["ok", "error"]);
    // The unchanged album may have been changed and put back before the
    // re-read, so what the request did to it is not known, and the receipt
    // stays open rather than settling as a success.
    expect(applied.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(lidarr.albums().find((album) => album.id === albumTwo)?.monitored).toBe(true);
  });

  it("leaves the outcome unknown when the re-read does not account for every album", async () => {
    // Unobserved states: a re-read answering with nothing, one leaving an
    // album out, and one that does not say whether an album is monitored.
    const rereads: ((albums: readonly Record<string, unknown>[]) => unknown)[] = [
      () => [],
      (albums) => albums.filter((album) => album.id === albumOne),
      (albums) => albums.map(({ monitored: _monitored, ...rest }) => rest),
    ];
    for (const [index, reread] of rereads.entries()) {
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
      const artist = await artistRecord();
      const one = await albumRecord(albumOne, artist.reference);
      const two = await albumRecord(albumTwo, artist.reference);
      lidarr.monitorOnly([]);
      lidarr.fail({
        method: "GET",
        route: "album",
        status: 200,
        body: reread(
          lidarr.albums().filter((album) => album.id === albumOne || album.id === albumTwo),
        ),
        times: 1,
      });

      const result = await change({
        intent: "set_monitoring",
        mode: "apply",
        items: [one.reference, two.reference],
        monitored: false,
      });

      // Nothing established what the acknowledged request did, so the receipt
      // stays open rather than licensing a resend.
      expect(result.mutation?.receipt?.state, String(index)).toBe("outcome_unknown");
      expect(
        result.applications[0]?.items?.map((item) => item.error?.code),
        String(index),
      ).toEqual(["unexpected_response", "unexpected_response"]);
    }
  });

  it("leaves an answered request a re-read shows changed nothing unknown, and a repeat sends nothing", async () => {
    // Another client may have restored the state before the re-read, so the
    // re-read proves nothing about what the answered request did.
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);
    lidarr.monitorOnly([]);
    const args = {
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference, two.reference],
      monitored: false,
    };

    const first = await change(args);
    expect(first.applications[0]?.items?.map((item) => item.status)).toEqual(["error", "error"]);
    expect(first.mutation?.receipt?.state).toBe("outcome_unknown");

    lidarr.monitorOnly(undefined);
    const second = await change(args);
    expect(second.mutation?.receipt?.reference).toBe(first.mutation?.receipt?.reference);
    expect(sent("PUT", "album/monitor")).toHaveLength(1);
  });

  it("leaves an accepted request unknown where its re-read is answered 503, and the read it names then shows it", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const albums = { view: "albums", artist: artist.reference, applications: ["lidarr"] };
    const args = {
      intent: "set_monitoring",
      mode: "apply",
      items: [album.reference],
      monitored: false,
    };
    const shown = async () =>
      (await view(albums)).find(({ id }) => id === String(albumOne)) as unknown;
    expect(await shown()).toMatchObject({ monitoring: { monitored: true } });
    // It answers the re-read, and the read made while the outage lasts.
    lidarr.onRequest(({ method }) => {
      if (method === "PUT")
        lidarr.fail({ method: "GET", route: "album", status: 503, body: {}, times: 2 });
    });

    const unknown = await change(args);

    expect(unknown.mutation?.receipt?.state).toBe("outcome_unknown");
    const error = outcome(unknown).error;
    expect(error).toMatchObject({
      code: "unavailable_application",
      recoverable: true,
      remediation: unknownOutcomeAdvice("arr_library_change", "set_monitoring"),
    });
    expect(error?.remediation).toContain("Read the records again with arr_library_query");
    expect(outcome(unknown).items).toMatchObject([{ status: "error", error }]);

    expect(outcome(await call(queryTool, albums)).error).toMatchObject({
      code: "unavailable_application",
      recoverable: true,
    });
    expect(await shown()).toMatchObject({ monitoring: { monitored: false } });

    const repeated = await change(args);
    expect(repeated.mutation?.receipt).toEqual(unknown.mutation?.receipt);
    expect(sent("PUT", "album/monitor")).toHaveLength(1);
  });

  it("confirms only the albums it asked about, whatever else the re-read returns", async () => {
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);
    const other = lidarr.albums().find((album) => album.id !== albumOne && album.id !== albumTwo);
    if (other === undefined) {
      throw new Error("Expected a third recorded album");
    }
    lidarr.monitorOnly([]);
    // A re-read answering with an album it was not asked about, already in the
    // requested state, beside the two unchanged: an unobserved state.
    lidarr.fail({
      method: "GET",
      route: "album",
      status: 200,
      body: [
        ...lidarr.albums().filter((album) => album.id === albumOne || album.id === albumTwo),
        { ...other, monitored: false },
      ],
      times: 1,
    });

    const result = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference, two.reference],
      monitored: false,
    });

    expect(result.applications[0]?.items?.map((item) => item.status)).toEqual(["error", "error"]);
    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  it("reports an album already in the requested state on its own, whatever the request's outcome", async () => {
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);
    lidarr.patchAlbum(albumOne, { monitored: false });
    lidarr.fail({ method: "PUT", route: "album/monitor", status: 500, body: { message: "x" } });

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference, two.reference],
      monitored: false,
    });

    expect(bodyOf(sent("PUT", "album/monitor")[0])).toEqual({
      albumIds: [albumTwo],
      monitored: false,
    });
    const [unchanged, failed] = applied.applications[0]?.items ?? [];
    expect(unchanged?.status).toBe("ok");
    expect(unchanged?.warnings).toEqual([
      "this record already matched the requested state; nothing was sent for it",
    ]);
    expect(failed?.status).toBe("error");
  });

  it("fails only an album that cannot be read, and changes the other", async () => {
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);
    lidarr.fail({ method: "GET", route: `album/${albumTwo}`, status: 500, body: {} });

    const partial = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference, two.reference],
      monitored: false,
    });

    expect(partial.status).toBe("partial");
    expect(partial.applications[0]?.items?.map((item) => item.status)).toEqual(["ok", "error"]);
    expect(bodyOf(sent("PUT", "album/monitor")[0])).toEqual({
      albumIds: [albumOne],
      monitored: false,
    });
  });

  it("writes an artist's whole record and discloses the move job Lidarr queues for it", async () => {
    const artist = await artistRecord();
    const held = structuredClone(heldArtist());
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [artist.reference],
      monitored: false,
    });
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([expect.stringContaining("queue the application's move job")]),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    const [put] = sent("PUT", `artist/${recordedArtist}`);
    expect(bodyOf(put)).toEqual({ ...held, monitored: false });
  });
});

describe("Lidarr edits", () => {
  it("edits an artist's profiles and new-album monitoring over its whole record", async () => {
    const artist = await artistRecord();
    const { qualityProfile, metadataProfile } = await configuration();
    const requested = heldArtist().metadataProfileId;
    // The artist on the other recorded metadata profile, so the edit has to
    // switch it: an unobserved state.
    heldArtist().metadataProfileId = requested === 1 ? 2 : 1;
    const held = structuredClone(heldArtist());

    const planned = await change({
      intent: "edit_media",
      mode: "plan",
      items: [artist.reference],
      changes: { qualityProfile, metadataProfile, monitorNewItems: "none" },
    });
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("metadata profile"),
        expect.stringContaining("new-item monitoring"),
        expect.stringContaining("queue the application's move job"),
        // `ArtistEditedService` queues a refresh when the metadata profile changes.
        "refresh 1 artist record(s) whose metadata profile changes, which can change which albums the library holds",
      ]),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("PUT", `artist/${recordedArtist}`)[0])).toEqual({
      ...held,
      metadataProfileId: requested,
      monitorNewItems: "none",
    });
    expect(heldArtist()).toEqual({
      ...held,
      metadataProfileId: requested,
      monitorNewItems: "none",
    });
  });

  it("refuses another application's field for Lidarr before anything is written", async () => {
    const artist = await artistRecord();
    const monitorNewItems = "new";
    expect(heldArtist().monitorNewItems).not.toBe(monitorNewItems);
    const result = await change({
      intent: "edit_media",
      mode: "apply",
      items: [artist.reference],
      changes: { seriesType: "anime", monitorNewItems },
    });
    expect(result.applications[0]?.error).toMatchObject({
      code: "invalid_input",
      recoverable: true,
      remediation: "Leave out changes.seriesType.",
    });
    expect(lidarr.writes).toEqual([]);

    const advised = await change({
      intent: "edit_media",
      mode: "apply",
      items: [artist.reference],
      changes: { monitorNewItems },
    });
    expect(advised.status).toBe("ok");
    expect(heldArtist().monitorNewItems).toBe("new");
  });

  it("re-points an artist at a root folder by its path, not its display name", async () => {
    const artist = await artistRecord();
    const { rootFolder } = await configuration();
    const held = heldArtist();
    held.path = "/media/example/elsewhere/example-3";
    held.rootFolderPath = "/media/example/elsewhere";

    const applied = await change({
      intent: "edit_media",
      mode: "apply",
      items: [artist.reference],
      changes: { rootFolder },
    });

    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("PUT", `artist/${recordedArtist}`)[0])).toMatchObject({
      rootFolderPath: "/media/example/example-1/example-2",
    });
    // The move job Lidarr queues on the update leaves the files where they are
    // and records the artist's track files under the new folder.
    expect(disclosure(applied)).toContain(
      "the application's queued move job leaves the files where they are, but records the track files of the re-pointed artist record(s) under the new folder",
    );
    expect(disclosure(applied)).not.toMatch(/files (are|were) moved/u);
  });
});

describe("Lidarr deletions during album imports", () => {
  const owner = "lidarr\u0000id:import";
  function holdAlbum(artist = 17, album = albumTwo) {
    const claims = context.state.downloadClaims;
    expect(claims.tryClaim(owner)).toBe("claimed");
    expect(
      claims.tryClaimTargets(
        owner,
        [`lidarr\u0000album:${album}`],
        [folderTarget("lidarr", artist), sourceBarriers("lidarr", "import").shared],
      ),
    ).toBe(true);
  }

  function deletion(items: string[], deleteFiles = true, mode = "apply") {
    return { intent: "delete_media", mode, items, deleteFiles, addImportListExclusion: false };
  }

  it("plans normally but refuses an artist removal during an album import, leaving it retryable", async () => {
    const artist = await artistRecord();
    const { downloadClaims } = context.state;
    holdAlbum();
    const planned = await change(deletion([artist.reference], false, "plan"));
    expect(planned.status).toBe("ok");
    const apply = () => change({ mode: "apply", plan: planned.mutation?.plan });
    const refused = await apply();
    expect(errorCode(refused)).toBe("conflict");
    expect(refused.mutation?.receipt?.state).toBe("failed");
    expect(sent("DELETE", "artist/17")).toEqual([]);
    downloadClaims.release(owner);
    expect((await apply()).status).toBe("ok");
    expect(sent("DELETE", "artist/17")).toHaveLength(1);
    expect(downloadClaims.size).toBe(0);
  });

  it.each([true, false])(
    "refuses album deletion until an import releases that album (deleteFiles: %s)",
    async (deleteFiles) => {
      const album = await albumRecord(albumTwo);
      const { downloadClaims } = context.state;
      holdAlbum();
      const args = deletion([album.reference], deleteFiles);
      expect(errorCode(await change(args))).toBe("conflict");
      expect(sent("DELETE", "album/64")).toEqual([]);
      downloadClaims.release(owner);
      expect((await change(args)).status).toBe("ok");
      expect(downloadClaims.size).toBe(0);
    },
  );

  it.each(["artist", "album"])(
    "validates a planned %s deletion after refreshing an import",
    async (kind) => {
      const selected = kind === "artist" ? await artistRecord() : await albumRecord(albumTwo);
      const planned = await change(deletion([selected.reference], true, "plan"));
      const { downloadClaims } = context.state;
      holdAlbum();
      downloadClaims.markPending(owner, {
        action: "import",
        application: "lidarr",
        kind: "album",
        mediaId: 17,
        unitIds: [albumTwo],
        commandId: "77",
        attemptedAt: 0,
      });
      // An import finishing during validation, with a changed file or total size.
      const file = lidarr.trackFiles().find((row) => row.albumId === albumTwo);
      if (!file) throw new Error("Expected a track file");
      lidarr.replaceCommands([{ id: 77, name: "ManualImport", status: "completed" }]);
      lidarr.onRequest(({ route }) => {
        if (route !== "command/77") return;
        if (kind === "artist") heldArtist().statistics = { sizeOnDisk: 123456789 };
        else file.path = `${String(file.path)}.new`;
      });
      const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
      expect(sent("GET", "command/77")).toHaveLength(1);
      expect(errorCode(applied)).toBe("stale_plan");
      expect(sent("DELETE", /./u)).toEqual([]);
      expect(downloadClaims.size).toBe(0);
    },
  );

  it("reserves the album again after a failed advisory read requires another claim attempt", async () => {
    const album = await albumRecord(albumTwo);
    lidarr.fail({ method: "GET", route: "album/64", status: 503, body: {}, times: 1 });
    const observed: number[] = [];
    lidarr.onRequest(({ route }) => {
      if (route === "album/64") observed.push(context.state.downloadClaims.size);
    });
    const result = await change(deletion([album.reference]));
    expect(result.status).toBe("ok");
    expect(observed).toEqual([0, 1, 1, 1]);
    expect(context.state.downloadClaims.size).toBe(0);
  });

  it("checks a pending import only once across file deletions, even for another artist's source", async () => {
    const { downloadClaims } = context.state;
    holdAlbum(7, 32);
    downloadClaims.markPending(owner, {
      application: "lidarr",
      kind: "album",
      action: "import",
      mediaId: 7,
      unitIds: [32],
      commandId: "77",
      attemptedAt: 0,
    });
    lidarr.replaceCommands([{ id: 77, name: "ManualImport", status: "started" }]);
    const result = await change(
      deletion([(await albumRecord(albumOne)).reference, (await albumRecord(albumTwo)).reference]),
    );
    expect(outcome(result).items).toMatchObject([
      { error: { code: "conflict" } },
      { error: { code: "conflict" } },
    ]);
    expect(sent("DELETE", /./u)).toHaveLength(0);
    expect(sent("GET", "command/77")).toHaveLength(1);
    expect(downloadClaims.size).toBe(1);
  });

  it.each(["artist", "album"])(
    "keeps contention local to the busy %s and releases every deletion claim",
    async (kind) => {
      const first = await albumRecord(albumOne);
      const second = kind === "artist" ? await artistRecord("18") : await albumRecord(albumTwo);
      const { downloadClaims } = context.state;
      holdAlbum();
      const batch = deletion([second.reference, first.reference], false);
      const result = await change(batch);
      expect(outcome(result).items).toMatchObject([
        { error: { code: "conflict" } },
        { status: "ok" },
      ]);
      expect(sent("DELETE", /./u)).toMatchObject([{ route: "album/63" }]);
      expect(downloadClaims.size).toBe(1);
      downloadClaims.release(owner);
      const replay = await change(batch);
      expect(replay.mutation?.receipt).toEqual(result.mutation?.receipt);
      expect(outcome(replay).items?.[0]?.error?.remediation).toMatch(/new.*only.*record/i);
      expect(sent("DELETE", /./u)).toHaveLength(1);
      expect((await change(deletion([second.reference], false))).status).toBe("ok");
      expect(sent("DELETE", kind === "artist" ? "artist/18" : "album/64")).toHaveLength(1);
      expect(downloadClaims.size).toBe(0);
    },
  );
});

describe("Lidarr deletions", () => {
  it("deletes a track file, and an album with its files, when a file names an unreadable artist", async () => {
    const album = await albumRecord(albumOne);
    const [file] = (await view({ view: "track_files", artist: (await artistRecord()).reference }))
      .filter((published) => published.id !== undefined)
      .filter((published) =>
        lidarr
          .trackFiles()
          .some((held) => String(held.id) === published.id && held.albumId === albumOne),
      );
    const held = lidarr.trackFiles().find((candidate) => String(candidate.id) === file?.id);
    if (held === undefined) {
      throw new Error("Expected a track file of the album");
    }
    // An artist id that is not an identifier, on a file deleted by its album:
    // an unobserved state.
    held.artistId = "x";

    const recording = recordingContext();
    const deleted = await change(
      { intent: "delete_file", mode: "apply", files: [file?.reference] },
      recording.context,
    );
    expect(recording.asked).toEqual([
      [titleLockKey("artist", String(heldArtist().foreignArtistId))],
    ]);
    expect(deleted.status).toBe("ok");
    expect(sent("DELETE", `trackfile/${String(held.id)}`)).toHaveLength(1);
    const withFiles = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: true,
    });
    expect(withFiles.status).toBe("ok");
    expect(sent("DELETE", `album/${albumOne}`)).toHaveLength(1);
  });

  it("deletes an album with its files when a listed file names its album in a form not read", async () => {
    const album = await albumRecord(albumOne);
    const file = lidarr.trackFiles().find((held) => held.albumId === albumOne);
    if (file === undefined) {
      throw new Error("Expected a track file of the album");
    }
    // The album id written as text: an unobserved state. The listing is
    // selected by the album, so the id is not read.
    file.albumId = String(albumOne);
    const args = {
      intent: "delete_media",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: true,
    };

    expect((await change({ ...args, mode: "plan" })).status).toBe("ok");
    expect((await change({ ...args, mode: "apply" })).status).toBe("ok");
    expect(sent("DELETE", `album/${albumOne}`)).toHaveLength(1);
  });

  it("deletes an album with its files when one file carries a field the deletion does not read", async () => {
    const album = await albumRecord(albumOne);
    const file = lidarr.trackFiles().find((held) => held.albumId === albumOne);
    if (file === undefined) {
      throw new Error("Expected a track file of the album");
    }
    // A quality this server cannot read, on a file the deletion only locates:
    // an unobserved state.
    file.quality = "not-a-quality";
    const args = {
      intent: "delete_media",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: true,
    };

    expect((await change({ ...args, mode: "plan" })).status).toBe("ok");
    expect((await change({ ...args, mode: "apply" })).status).toBe("ok");
    expect(sent("DELETE", `album/${albumOne}`)).toHaveLength(1);
  });

  it("refuses a different album returned for the selected id", async () => {
    const album = await albumRecord(albumTwo);
    // Unobserved reply for a different album under the same artist.
    lidarr.fail({
      method: "GET",
      route: "album/64",
      status: 200,
      body: lidarr.albums().find((row) => row.id === albumOne),
    });
    const result = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });
    expect(outcome(result).items).toMatchObject([{ error: { code: "unexpected_response" } }]);
    expect(sent("DELETE", /./u)).toEqual([]);
  });

  it("refuses background album deletion when the album names no metadata id", async () => {
    const album = await albumRecord(albumTwo);
    // An unobserved record with a blank id cannot be matched to queued adds.
    lidarr.patchAlbum(albumTwo, { foreignAlbumId: "  " });
    const result = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });
    expect(outcome(result).items).toMatchObject([{ error: { code: "unexpected_response" } }]);
    expect(sent("DELETE", /./u)).toEqual([]);
  });

  it("warns about lost album deletion answers even on receipt replay", async () => {
    const album = await albumRecord(albumTwo);
    const args = {
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    };
    lidarr.loseWriteAnswers(true);
    const lost = await change(args);
    const warnings = lost.applications[0]?.items?.[0]?.warnings;
    expect(warnings).toEqual([
      expect.stringMatching(/may.*background.*Wait.*album.*new files.*deleted/u),
    ]);
    expect((await change(args)).applications[0]?.items?.[0]?.warnings).toEqual(warnings);
    expect(sent("DELETE", "album/64")).toHaveLength(1);
  });

  it("reports an artist's file deletion as requested and unconfirmed, in the plan, the result, and the receipt", async () => {
    const artist = await artistRecord();
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [artist.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });
    const said = disclosure(planned);
    expect(said).toContain("request that the application delete the files");
    expect(said).toContain("cannot confirm");
    expect(said).toContain("skips deleting");
    expect(said).not.toMatch(/(^|\n)delete the files/u);
    // The plan's items do not report the unconfirmed outcome as already true.
    expect(planned.applications[0]?.items?.[0]?.warnings).toEqual([]);

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    const [deletion] = sent("DELETE", `artist/${recordedArtist}`);
    expect(deletion?.query).toEqual({ deleteFiles: "true", addImportListExclusion: "false" });
    const item = applied.applications[0]?.items?.[0];
    expect(item?.warnings).toEqual([
      "the record was removed; deletion of its files was requested and is unconfirmed",
      "the application skips deleting this artist's files when its folder is, or contains, another artist's folder",
      expect.stringMatching(
        /Wait for folder deletion.*artist.*reusing the folder.*new files.*deleted/u,
      ),
    ]);
    expect(JSON.stringify(applied)).not.toMatch(/files (were|are) deleted/u);

    // The receipt answers a repeat with the same report, and sends nothing.
    const before = lidarr.requests.length;
    const repeated = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(repeated.applications[0]?.items?.[0]?.warnings).toEqual(item?.warnings);
    expect(writesSince(before)).toEqual([]);
  });

  it("deletes an album with both flags explicit, and says it returns at the next refresh without an exclusion", async () => {
    const album = await albumRecord(albumOne);
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [album.reference],
      deleteFiles: false,
      addImportListExclusion: false,
    });
    const said = disclosure(planned);
    expect(said).toContain("returns at its artist's next refresh");
    expect(said).toContain("files are left on disk");
    expect(said).not.toContain("delete the files");

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(sent("DELETE", `album/${albumOne}`)[0]?.query).toEqual({
      deleteFiles: "false",
      addImportListExclusion: "false",
    });
    // A direct apply, or a replay of its receipt, still says what follows.
    expect(applied.applications[0]?.items?.[0]?.warnings).toEqual([
      "the record was removed; its files were left on disk",
      "the album returns at its artist's next refresh, since no import-list exclusion was added",
    ]);
    expect(outcome(applied).warnings).toEqual([]);
    const repeated = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(repeated.applications[0]?.items).toEqual(applied.applications[0]?.items);
  });

  it("refuses a selection naming an artist and one of its albums, sending nothing", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const before = lidarr.requests.length;

    for (const mode of ["plan", "apply"]) {
      const result = await change({
        intent: "delete_media",
        mode,
        items: [album.reference, artist.reference],
        deleteFiles: false,
        addImportListExclusion: true,
      });
      expect(errorCode(result), mode).toBe("invalid_input");
      expect(outcome(result).error?.message, mode).toContain("name one or the other");
    }
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses a selection naming an artist and an album whose artist cannot be read, sending nothing", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const before = lidarr.requests.length;

    // An album record naming no artist, or an artist id that is not one: an
    // unobserved state.
    for (const artistId of [undefined, "seventeen", 0]) {
      lidarr.patchAlbum(albumOne, { artistId });
      const result = await change({
        intent: "delete_media",
        mode: "apply",
        items: [album.reference, artist.reference],
        deleteFiles: false,
        addImportListExclusion: true,
      });
      expect(result.status, String(artistId)).toBe("error");
      expect(result.applications[0]?.items, String(artistId)).toBeUndefined();
    }
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses a mixed deletion with the album's artist read's own error when only that read fails", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    // The artist's first two reads fail: the one that finds the claim, and the
    // one made for the album under it. Its own read as a selected record
    // succeeds.
    lidarr.fail({
      method: "GET",
      route: `artist/${recordedArtist}`,
      status: 429,
      body: {},
      times: 2,
    });

    const result = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference, artist.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });

    expect(outcome(result).error).toMatchObject({ code: "rate_limit", recoverable: true });
    expect(lidarr.writes).toEqual([]);
  });

  it("deletes an album beside one that names no artist when the selection names no artist", async () => {
    const one = await albumRecord(albumOne);
    const two = await albumRecord(albumTwo);
    // An album record naming no artist: an unobserved state.
    lidarr.patchAlbum(albumOne, { artistId: undefined });

    const result = await change({
      intent: "delete_media",
      mode: "apply",
      items: [one.reference, two.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });

    expect(result.applications[0]?.items?.map((item) => item.status)).toEqual(["error", "ok"]);
    expect(lidarr.writes.map((write) => `${write.method} ${write.route}`)).toEqual([
      `DELETE album/${albumTwo}`,
    ]);
  });

  it("refuses a selection naming an artist when a read of one of its records fails, sending nothing", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const before = lidarr.requests.length;

    // The album's read fails, so whether it is under the artist is not known;
    // and the artist's read fails, so it was never read at all.
    // Every read of it fails: the claim lookup's, and each made under the
    // claim, so the refusal is the read's own and not the overlap's.
    for (const [route, times] of [
      [`album/${albumOne}`, 2],
      [`artist/${recordedArtist}`, 3],
    ] as const) {
      lidarr.fail({ method: "GET", route, status: 503, body: { message: "x" }, times });
      const result = await change({
        intent: "delete_media",
        mode: "apply",
        items: [album.reference, artist.reference],
        deleteFiles: false,
        addImportListExclusion: true,
      });
      expect(result.status, route).toBe("error");
      expect(errorCode(result), route).toBe("unavailable_application");
      expect(result.applications[0]?.items, route).toBeUndefined();
    }
    expect(writesSince(before)).toEqual([]);
  });

  it("deletes an artist beside an album the instance no longer holds", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    lidarr.fail({ method: "GET", route: `album/${albumOne}`, status: 404, body: {}, times: 2 });

    const result = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference, artist.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });

    expect(result.applications[0]?.items?.map((item) => item.status)).toEqual(["error", "ok"]);
    // The album that could not be read claims nothing; the artist reports its removal.
    expect(result.applications[0]?.items?.map((item) => item.warnings)).toEqual([
      [],
      ["the record was removed; its files were left on disk"],
    ]);
    expect(outcome(result).warnings).toEqual([]);
    expect(writesSince(0).map((write) => `${write.method} ${write.route}`)).toEqual([
      `DELETE artist/${recordedArtist}`,
    ]);
  });

  it("sends an album exclusion and makes no refresh caveat when one is asked for", async () => {
    const album = await albumRecord(albumTwo);
    const applied = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: true,
    });
    expect(applied.status).toBe("ok");
    expect(sent("DELETE", `album/${albumTwo}`)[0]?.query).toEqual({
      deleteFiles: "true",
      addImportListExclusion: "true",
    });
    expect(outcome(applied).warnings.join("\n")).not.toContain("next refresh");
    expect(outcome(applied).warnings.join("\n")).not.toContain("skips deleting");
    // An album's files are deleted after the answer as an artist's are.
    expect(summaries(applied)).toEqual(
      expect.arrayContaining([expect.stringContaining("request that the application delete")]),
    );
    expect(applied.applications[0]?.items?.[0]?.warnings).toEqual([
      "the record was removed; deletion of its files was requested and is unconfirmed",
      expect.stringMatching(/Wait.*album.*new files.*deleted/u),
    ]);
  });

  it("reports no file deletion for an artist deleted without its files", async () => {
    const artist = await artistRecord();
    const applied = await change({
      intent: "delete_media",
      mode: "apply",
      items: [artist.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });

    expect(applied.status).toBe("ok");
    expect(sent("DELETE", `artist/${recordedArtist}`)[0]?.query).toEqual({
      deleteFiles: "false",
      addImportListExclusion: "true",
    });
    expect(disclosure(applied)).not.toContain("delete the files");
    expect(disclosure(applied)).not.toContain("skips deleting");
    expect(applied.applications[0]?.items?.[0]?.warnings).toEqual([
      "the record was removed; its files were left on disk",
    ]);
  });
});

describe("a Lidarr record change the instance refuses", () => {
  it.each([
    ["an artist's monitoring", `artist/${recordedArtist}`],
    ["its albums' monitoring", "album/monitor"],
    ["an artist edit", `artist/${recordedArtist}`],
  ])("settles %s failed, and sends it again on retry", async (changed, route) => {
    const artist = await artistRecord();
    const args =
      changed === "an artist edit"
        ? {
            intent: "edit_media",
            mode: "apply",
            items: [artist.reference],
            changes: { monitorNewItems: heldArtist().monitorNewItems === "none" ? "all" : "none" },
          }
        : {
            intent: "set_monitoring",
            mode: "apply",
            items:
              route === "album/monitor"
                ? [
                    (await albumRecord(albumOne, artist.reference)).reference,
                    (await albumRecord(albumTwo, artist.reference)).reference,
                  ]
                : [artist.reference],
            monitored: false,
          };
    lidarr.fail({ method: "PUT", route, status: 400, body: {}, times: 1 });

    const refused = await change(args);
    expect(refused.status).toBe("error");
    expect(outcome(refused).items?.map((item) => item.error?.code)).toEqual(
      args.items.map(() => "upstream_rejection"),
    );
    expect(refused.mutation?.receipt?.state).toBe("failed");

    const retried = await change(args);
    expect(retried.status).toBe("ok");
    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(sent("PUT", route)).toHaveLength(2);
  });

  it("settles an artist add failed, and sends it again on retry", async () => {
    const args = await addArgs(newArtist, "artist");
    lidarr.fail({ method: "POST", route: "artist", status: 400, body: {}, times: 1 });

    expect((await change(args)).mutation?.receipt?.state).toBe("failed");
    expect((await change(args)).status).toBe("ok");
    expect(sent("POST", "artist")).toHaveLength(2);
  });

  it.each([
    ["an artist add", "artist", newArtist],
    ["an album add under a new artist", "album", newAlbum],
    [
      "an album add under an artist the library holds",
      "album",
      "00000000-0000-4000-8000-000000000014",
    ],
  ] as const)(
    "settles %s answered 404 failed as an unexpected response, and sends it again on retry",
    async (_, kind, id) => {
      const args = await addArgs(id, kind);
      lidarr.fail({ method: "POST", route: kind, status: 404, body: {}, times: 1 });

      const refused = await change(args);
      expect(outcome(refused).error).toMatchObject({
        code: "unexpected_response",
        recoverable: false,
        remediation:
          "The application's operator has to check its version and the address this server uses for it.",
      });
      expect(refused.mutation?.receipt?.state).toBe("failed");
      expect(summaries(refused)).toEqual([]);

      const retried = await change(args);
      expect(retried.status).toBe("ok");
      expect(retried.mutation?.receipt?.state).toBe("succeeded");
      expect(sent("POST", kind)).toHaveLength(2);
    },
  );

  it("settles an artist add answered 409 failed as a conflict, and sends it again on retry", async () => {
    const args = await addArgs(newArtist, "artist");
    lidarr.fail({
      method: "POST",
      route: "artist",
      status: 409,
      body: { message: "constraint failed at http://user:secret-token@lidarr.example.invalid" },
      times: 1,
    });

    const refused = await change(args);
    expect(outcome(refused).error).toMatchObject({
      code: "conflict",
      message: "lidarr: the application reported a conflict, and this request added nothing",
      recoverable: true,
      remediation:
        "Check whether the title is already in the library, and retry only if it is not.",
    });
    expect(JSON.stringify(refused)).not.toMatch(/constraint|secret-token/u);
    expect(refused.mutation?.receipt?.state).toBe("failed");
    expect(summaries(refused)).toEqual([]);

    const retried = await change(args);
    expect(retried.status).toBe("ok");
    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(sent("POST", "artist")).toHaveLength(2);
  });

  it.each([
    ["a new artist", newAlbum],
    ["an artist the library holds", "00000000-0000-4000-8000-000000000014"],
  ])(
    "leaves an album add under %s answered 409 unknown, and sends nothing on a repeat",
    async (_, id) => {
      const args = await addArgs(id, "album");
      lidarr.fail({
        method: "POST",
        route: "album",
        status: 409,
        body: { message: "constraint failed at http://user:secret-token@lidarr.example.invalid" },
        times: 1,
      });

      const refused = await change(args);
      expect(refused.status).toBe("error");
      expect(outcome(refused).error).toMatchObject({
        code: "conflict",
        message:
          "lidarr: the application reported a conflict; this request did not add the album, but it may have added its artist or removed an import-list exclusion",
        remediation:
          "Check the library for the album and its artist before retrying. If only the artist is there, refresh it in Lidarr first. If the album is missing, look it up again and add it from the new result; repeating this exact call sends nothing.",
      });
      expect(JSON.stringify(refused)).not.toMatch(/constraint|secret-token/u);
      // Nothing was added under the artist, so nothing says that it was.
      expect(outcome(refused).warnings).toEqual([]);
      expect(summaries(refused)).not.toEqual([]);
      expect(refused.mutation?.receipt?.state).toBe("outcome_unknown");

      const repeated = await change(args);
      expect(repeated.mutation?.receipt).toEqual(refused.mutation?.receipt);
      expect(sent("POST", "album")).toHaveLength(1);

      // The recovery the remediation names: a new lookup's result is a new request.
      const again = await change(await addArgs(id, "album"));
      expect(again.status).toBe("ok");
      expect(sent("POST", "album")).toHaveLength(2);
    },
  );

  it("adds an album refused after its artist was added once that artist is refreshed, and not before", async () => {
    const args = await addArgs(newAlbum, "album");
    lidarr.refuseNextAlbum();

    const refused = await change(args);
    expect(errorCode(refused)).toBe("conflict");
    expect(refused.mutation?.receipt?.state).toBe("outcome_unknown");
    const artist = heldBy(newAlbumArtist);
    expect(artist.addOptions).toBeDefined();

    const before = lidarr.requests.length;
    const repeated = await change(args);
    expect(repeated.mutation?.receipt).toEqual(refused.mutation?.receipt);
    const pending = await change(await addArgs(newAlbum, "album"));
    expect(errorCode(pending)).toBe("conflict");
    expect(outcome(pending).error?.message).toContain("still applying");
    expect(writesSince(before)).toEqual([]);

    // The artist's refresh applies its add options and clears them.
    lidarr.settle(Number(artist.id));
    const added = await change(await addArgs(newAlbum, "album"));
    expect(added.status).toBe("ok");
    expect(added.mutation?.receipt?.state).toBe("succeeded");
    expect(sent("POST", "album")).toHaveLength(2);
    expect(lidarr.albums()).toContainEqual(
      expect.objectContaining({ foreignAlbumId: newAlbum, artistId: artist.id }),
    );
  });

  it("settles a rename failed, and sends it again on retry", async () => {
    const artist = await artistRecord();
    const file = lidarr.trackFiles().find((row) => String(row.artistId) === recordedArtist);
    // A preview that proposes something, built from a recorded track file: an
    // unobserved state.
    lidarr.proposeRenames([
      {
        artistId: file?.artistId,
        albumId: file?.albumId,
        trackNumbers: [1],
        trackFileId: file?.id,
        existingPath: file?.path,
        newPath: `${String(file?.path)}.renamed`,
      },
    ]);
    const args = { intent: "rename", mode: "apply", media: artist.reference };
    lidarr.fail({ method: "POST", route: "command", status: 400, body: {}, times: 1 });

    expect((await change(args)).mutation?.receipt?.state).toBe("failed");
    expect((await change(args)).status).toBe("ok");
    expect(sent("POST", "command")).toHaveLength(2);
  });
});

describe("a Lidarr deletion the instance refuses", () => {
  it("settles a deletion refused for every record failed, and sends it again on retry", async () => {
    for (const status of [429, 400]) {
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
      const artist = await artistRecord();
      const args = {
        intent: "delete_media",
        mode: "apply",
        items: [artist.reference],
        deleteFiles: false,
        addImportListExclusion: false,
      };
      lidarr.fail({
        method: "DELETE",
        route: `artist/${recordedArtist}`,
        status,
        body: {},
        times: 1,
      });

      const refused = await change(args);
      expect(refused.applications[0]?.items?.[0]?.status, String(status)).toBe("error");
      expect(refused.applications[0]?.items?.[0]?.warnings, String(status)).toEqual([]);
      expect(refused.mutation?.receipt?.state, String(status)).toBe("failed");

      const retried = await change(args);
      expect(retried.status, String(status)).toBe("ok");
      expect(sent("DELETE", `artist/${recordedArtist}`), String(status)).toHaveLength(2);
    }
  });
});

describe("Lidarr track files", () => {
  async function trackFiles() {
    return view({ view: "track_files", artist: (await artistRecord()).reference });
  }

  it.each([
    ["a different id", "unexpected_response"],
    ["a duplicate", "unexpected_response"],
    ["an extra file", "unexpected_response"],
    ["a missing file", "stale_reference"],
    ["a 404", "stale_reference"],
  ])("refuses a track-file response with %s before claiming or deleting", async (answer, code) => {
    const [file] = await trackFiles();
    const row = lidarr.trackFiles().find((record) => String(record.id) === file?.id);
    const other = lidarr.trackFiles().find((record) => String(record.id) !== file?.id);
    if (file === undefined || row === undefined || other === undefined) {
      throw new Error("Expected two recorded track files");
    }
    // An inconsistent or missing answer to a bounded read: unobserved states.
    const replies: Record<string, unknown> = {
      "a different id": [other],
      "a duplicate": [row, row],
      "an extra file": [row, other],
      "a missing file": [],
      "a 404": {},
    };
    lidarr.fail({
      method: "GET",
      route: "trackfile",
      status: answer === "a 404" ? 404 : 200,
      body: replies[answer],
    });
    const recording = recordingContext();
    for (const mode of ["plan", "apply"]) {
      const result = await change(
        { intent: "delete_file", mode, files: [file.reference] },
        recording.context,
      );
      expect(result.applications[0]?.items?.[0]?.error?.code, mode).toBe(code);
    }
    expect(recording.asked.flat()).toEqual([]);
    expect(lidarr.writes).toEqual([]);
  });

  it("refuses a planned deletion when the file id changes under the claim", async () => {
    const [file] = await trackFiles();
    const wrong = lidarr.trackFiles().find((record) => String(record.id) !== file?.id);
    const planned = await change({ intent: "delete_file", mode: "plan", files: [file?.reference] });
    let reads = 0;
    lidarr.onRequest((request) => {
      if (request.route === "trackfile" && ++reads === 2) {
        // The claim read found the right file, but the second read returns another.
        lidarr.fail({ method: "GET", route: "trackfile", status: 200, body: [wrong] });
      }
    });
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(errorCode(applied)).toBe("stale_plan");
    expect(lidarr.writes).toEqual([]);
  });

  it("fails a file whose album id is not a whole number on its own, and deletes the file beside it", async () => {
    const files = (await trackFiles()) as readonly (Published & {
      lidarr?: { albumId?: number };
    })[];
    const [odd, kept] = files.filter((file) => file.lidarr?.albumId === files[0]?.lidarr?.albumId);
    const held = lidarr.trackFiles().find((file) => String(file.id) === odd?.id);
    if (held === undefined || kept === undefined) {
      throw new Error("Expected two track files of one album");
    }
    // An album id that is not an identifier: an unobserved state.
    held.albumId = Number(held.albumId) + 0.5;

    const applied = await change({
      intent: "delete_file",
      mode: "apply",
      files: [odd?.reference, kept.reference],
    });

    expect(applied.applications[0]?.items?.map((item) => item.status)).toEqual(["error", "ok"]);
    expect(sent("DELETE", /^trackfile\//u).map((request) => request.route)).toEqual([
      `trackfile/${kept.id}`,
    ]);
  });

  it("deletes a track file from disk and reports it deleted only once the request succeeded", async () => {
    const [file] = await trackFiles();
    const before = lidarr.requests.length;
    const planned = await change({ intent: "delete_file", mode: "plan", files: [file?.reference] });
    expect(disclosure(planned)).toContain("deleted from disk");

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    // The plan, the claim read and the re-read under the claim each select
    // exactly this file from the recorded list route.
    expect(
      lidarr.requests
        .slice(before)
        .filter((request) => request.method === "GET" && request.route.startsWith("trackfile"))
        .map(({ route, query }) => ({ route, query })),
    ).toEqual(Array(3).fill({ route: "trackfile", query: { trackFileIds: file?.id } }));
    expect(sent("DELETE", `trackfile/${file?.id}`)).toHaveLength(1);
  });

  it("refuses a track-file deletion answered 409 as a conflict, settles it failed, and sends it again on retry", async () => {
    const [file] = await trackFiles();
    const args = { intent: "delete_file", mode: "apply", files: [file?.reference] };
    lidarr.fail({
      method: "DELETE",
      route: /^trackfile\//u,
      status: 409,
      body: { message: "x" },
      times: 1,
    });

    const refused = await change(args);
    expect(refused.applications[0]?.items?.[0]?.error).toMatchObject({
      code: "conflict",
      recoverable: true,
    });
    expect(refused.applications[0]?.items?.[0]?.warnings).toEqual([]);
    expect(refused.mutation?.receipt?.state).toBe("failed");

    // A refusal changed nothing, so the same call is a retry rather than a repeat.
    const retried = await change(args);
    expect(retried.status).toBe("ok");
    expect(retried.applications[0]?.items?.[0]?.warnings).toEqual([
      "the file was deleted from disk",
    ]);
    expect(sent("DELETE", /^trackfile\//u)).toHaveLength(2);
  });

  it("leaves a track-file deletion whose answer was lost unknown, not refused", async () => {
    const [file] = await trackFiles();
    lidarr.loseWriteAnswers(true);
    const args = { intent: "delete_file", mode: "apply", files: [file?.reference] };
    const lost = await change(args);
    lidarr.loseWriteAnswers(false);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    const repeated = await change(args);
    expect(repeated.mutation?.receipt?.reference).toBe(lost.mutation?.receipt?.reference);
    expect(sent("DELETE", /^trackfile\//u)).toHaveLength(1);
  });

  it("reports a deleted file and a refused one of one album apart, and keeps both on a repeat", async () => {
    const files = (await trackFiles()) as readonly (Published & {
      lidarr?: { albumId?: number };
    })[];
    const [deleted, refused] = files.filter(
      (file) => file.lidarr?.albumId === files[0]?.lidarr?.albumId,
    );
    if (deleted === undefined || refused === undefined) {
      throw new Error("Expected two track files of one album");
    }
    const args = { intent: "delete_file", files: [deleted.reference, refused.reference] };

    const planned = await change({ ...args, mode: "plan" });
    expect(planned.applications[0]?.items?.map((item) => item.warnings)).toEqual([[], []]);

    lidarr.fail({
      method: "DELETE",
      route: `trackfile/${refused.id}`,
      status: 409,
      body: { message: "x" },
    });
    const applied = await change({ ...args, mode: "apply" });
    const items = applied.applications[0]?.items;
    expect(items?.map((item) => [item.status, item.error?.code, item.warnings])).toEqual([
      ["ok", undefined, ["the file was deleted from disk"]],
      ["error", "conflict", []],
    ]);

    const before = lidarr.requests.length;
    const repeated = await change({ ...args, mode: "apply" });
    expect(repeated.mutation?.receipt?.reference).toBe(applied.mutation?.receipt?.reference);
    expect(repeated.applications[0]?.items).toEqual(items);
    expect(writesSince(before)).toEqual([]);
    expect(sent("DELETE", /^trackfile\//u)).toHaveLength(2);
  });

  it("settles a call failed when one file cannot be read and the other's deletion is refused", async () => {
    const files = (await trackFiles()) as readonly (Published & {
      lidarr?: { albumId?: number };
    })[];
    const [unread, refused] = files.filter(
      (file) => file.lidarr?.albumId === files[0]?.lidarr?.albumId,
    );
    if (unread === undefined || refused === undefined) {
      throw new Error("Expected two track files of one album");
    }
    let unreadCalls = 0;
    lidarr.onRequest((request) => {
      if (
        request.route === "trackfile" &&
        request.query.trackFileIds === unread.id &&
        ++unreadCalls <= 2
      ) {
        lidarr.fail({ method: "GET", route: "trackfile", status: 503, body: {}, times: 1 });
      }
    });
    lidarr.fail({
      method: "DELETE",
      route: `trackfile/${refused.id}`,
      status: 409,
      body: { message: "x" },
      times: 1,
    });
    const args = {
      intent: "delete_file",
      mode: "apply",
      files: [unread.reference, refused.reference],
    };

    const failed = await change(args);
    expect(failed.applications[0]?.items?.map((item) => item.status)).toEqual(["error", "error"]);
    expect(failed.mutation?.receipt?.state).toBe("failed");

    // Nothing changed, so the same call is retried rather than answered from its receipt.
    const retried = await change(args);
    expect(retried.status).toBe("ok");
    expect(sent("DELETE", /^trackfile\//u)).toHaveLength(3);
  });

  it("refuses a selection spanning albums when one file reports no path, sending nothing", async () => {
    const files = await trackFiles();
    const byAlbum = new Map<string, Published>();
    for (const file of files as readonly (Published & { lidarr?: { albumId?: number } })[]) {
      byAlbum.set(String(file.lidarr?.albumId), file);
    }
    const [pathless, other] = [...byAlbum.values()];
    // A track file whose path the instance does not report: an unobserved state.
    const held = lidarr.trackFiles().find((file) => String(file.id) === pathless?.id);
    if (held === undefined || other === undefined) {
      throw new Error("Expected track files of two albums");
    }
    held.path = null;
    const before = lidarr.requests.length;

    const result = await change({
      intent: "delete_file",
      mode: "apply",
      files: [pathless?.reference, other.reference],
    });

    expect(errorCode(result)).toBe("invalid_input");
    expect(outcome(result).error?.message).toContain("same album");
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses a bulk selection spanning albums, sending nothing", async () => {
    const files = await trackFiles();
    const byAlbum = new Map<string, string>();
    for (const file of files as readonly (Published & { lidarr?: { albumId?: number } })[]) {
      byAlbum.set(String(file.lidarr?.albumId), file.reference);
    }
    expect(byAlbum.size).toBe(2);
    const before = lidarr.requests.length;

    const result = await change({
      intent: "delete_file",
      mode: "apply",
      files: [...byAlbum.values()],
    });

    expect(errorCode(result)).toBe("invalid_input");
    expect(outcome(result).error?.message).toContain("same album");
    expect(writesSince(before)).toEqual([]);
  });
});

describe("Lidarr renames and moves", () => {
  it("withholds an artist name or a proposed path that carries the configured key", async () => {
    const artist = await artistRecord();
    // Instance-written text carrying the configured key: an unobserved state.
    heldArtist().artistName = `Example ${lidarr.apiKey}`;
    const [file] = lidarr.trackFiles().filter((held) => held.albumId === albumOne);
    lidarr.proposeRenames([
      {
        artistId: file?.artistId,
        albumId: file?.albumId,
        trackNumbers: [1],
        trackFileId: file?.id,
        existingPath: file?.path,
        newPath: `/music/${lidarr.apiKey}/01.flac`,
      },
    ]);

    const planned = await change({ intent: "rename", mode: "plan", media: artist.reference });
    expect(planned.status).toBe("ok");
    expect(JSON.stringify(planned)).not.toContain(lidarr.apiKey);
    expect(disclosure(planned)).toContain("[withheld: contained a configured credential]");
  });

  it("quotes a name and a proposed path carrying no configured key as the instance wrote them", async () => {
    const artist = await artistRecord();
    // An artist named, and a path proposed, as a URL: an unobserved state.
    // Only a configured key is withheld from a rename's disclosure.
    const url = "https://files.example.invalid/01.flac";
    heldArtist().artistName = url;
    const [file] = lidarr.trackFiles().filter((held) => held.albumId === albumOne);
    lidarr.proposeRenames([
      {
        artistId: file?.artistId,
        albumId: file?.albumId,
        trackNumbers: [1],
        trackFileId: file?.id,
        existingPath: file?.path,
        newPath: url,
      },
    ]);

    const planned = await change({ intent: "rename", mode: "plan", media: artist.reference });
    expect(summaries(planned).join("\n")).toContain(`“${url}”`);
    expect(disclosure(planned)).toContain(`rename ${String(file?.path)} to ${url}`);
  });
  it("quotes a name carrying a separator as the instance wrote it", async () => {
    const artist = await artistRecord();
    // An artist named with a slash: an unobserved state.
    heldArtist().artistName = "AC/DC";
    const [file] = lidarr.trackFiles().filter((held) => held.albumId === albumOne);
    lidarr.proposeRenames([
      {
        artistId: file?.artistId,
        albumId: file?.albumId,
        trackNumbers: [1],
        trackFileId: file?.id,
        existingPath: file?.path,
        newPath: `${String(file?.path)}.renamed`,
      },
    ]);

    const planned = await change({ intent: "rename", mode: "plan", media: artist.reference });
    expect(summaries(planned).join("\n")).toContain("“AC/DC”");
  });

  it("refuses a rename whose artist cannot be claimed, in plan and apply, starting nothing", async () => {
    const cases = [
      {
        name: "an album naming no artist",
        code: "conflict",
        set: () => lidarr.patchAlbum(albumOne, { artistId: undefined }),
      },
      {
        name: "an artist that cannot be read",
        code: "unavailable_application",
        set: () =>
          lidarr.fail({ method: "GET", route: `artist/${recordedArtist}`, status: 503, body: {} }),
      },
      {
        name: "an artist naming no MusicBrainz id",
        code: "unexpected_response",
        set: () => {
          delete heldArtist().foreignArtistId;
        },
      },
    ];
    for (const { name, code, set } of cases) {
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
      const fresh = name.startsWith("an artist naming")
        ? (await artistRecord()).reference
        : (await albumRecord(albumOne)).reference;
      set();
      for (const mode of ["plan", "apply"]) {
        const result = await change({ intent: "rename", mode, media: fresh });
        expect(errorCode(result), `${name} ${mode}`).toBe(code);
      }
      expect(sent("POST", "command"), name).toEqual([]);
    }
  });

  it("renames and deletes under an artist whose add options are still pending", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    // An artist still being added: an unobserved state. Only adds, monitoring,
    // and edits wait for it to settle.
    lidarr.rearm(Number(recordedArtist));

    const renamed = await change({ intent: "rename", mode: "apply", media: artist.reference });
    expect(renamed.status).toBe("ok");
    const deleted = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });
    expect(deleted.status).toBe("ok");
    expect(sent("DELETE", `album/${albumOne}`)).toHaveLength(1);
  });

  it("names the artist or album a rename acts on, and refuses its plan once that name changes", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    for (const [media, record, field] of [
      [artist.reference, heldArtist(), "artistName"],
      [album.reference, lidarr.albums().find((held) => held.id === albumOne), "title"],
    ] as const) {
      if (record === undefined) {
        throw new Error("Expected the recorded album");
      }
      const files = lidarr.trackFiles().filter((file) => file.albumId === albumOne);
      // A preview that proposes something, built from recorded track files:
      // an unobserved state.
      lidarr.proposeRenames(
        files.slice(0, 1).map((file) => ({
          artistId: file.artistId,
          albumId: file.albumId,
          trackNumbers: [1],
          trackFileId: file.id,
          existingPath: file.path,
          newPath: `${String(file.path)}.renamed`,
        })),
      );
      const planned = await change({ intent: "rename", mode: "plan", media });
      expect(summaries(planned).join("\n"), field).toContain(`“${String(record[field])}”`);

      // Renamed upstream between the plan and its apply: an unobserved state.
      record[field] = "Example Renamed";
      const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
      expect(errorCode(applied), field).toBe("stale_plan");
    }
    expect(sent("POST", "command")).toEqual([]);
  });

  it("previews an artist's renames and starts RenameFiles with exactly the previewed files", async () => {
    const artist = await artistRecord();
    const files = lidarr.trackFiles().filter((file) => String(file.artistId) === recordedArtist);
    // A preview that proposes something: the instance held none, so these are
    // built from recorded track files.
    lidarr.proposeRenames(
      files.slice(0, 2).map((file) => ({
        artistId: file.artistId,
        albumId: file.albumId,
        trackNumbers: [1],
        trackFileId: file.id,
        existingPath: file.path,
        newPath: `${String(file.path)}.renamed`,
      })),
    );

    const planned = await change({ intent: "rename", mode: "plan", media: artist.reference });
    expect(planned.status).toBe("ok");
    expect(sent("GET", "rename").map((request) => request.query)).toEqual([
      { artistId: recordedArtist },
    ]);
    expect(lidarr.writes).toEqual([]);

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(applied.mutation?.job).toMatch(/^job_/u);
    expect(bodyOf(sent("POST", "command")[0])).toEqual({
      name: "RenameFiles",
      artistId: Number(recordedArtist),
      files: files.slice(0, 2).map((file) => file.id),
    });
  });

  it("starts RenameFiles on a direct apply, and sends none again when a lost answer is repeated", async () => {
    const artist = await artistRecord();
    const files = lidarr.trackFiles().filter((file) => String(file.artistId) === recordedArtist);
    // A preview that proposes something, built from recorded track files: an
    // unobserved state.
    lidarr.proposeRenames(
      files.slice(0, 1).map((file) => ({
        artistId: file.artistId,
        albumId: file.albumId,
        trackNumbers: [1],
        trackFileId: file.id,
        existingPath: file.path,
        newPath: `${String(file.path)}.renamed`,
      })),
    );
    const args = { intent: "rename", mode: "apply", media: artist.reference };

    // The answer to the command is lost: an unobserved state.
    lidarr.loseWriteAnswers(true);
    const lost = await change(args);
    lidarr.loseWriteAnswers(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    const repeated = await change(args);
    expect(repeated.mutation?.receipt?.reference).toBe(lost.mutation?.receipt?.reference);
    expect(sent("POST", "command")).toHaveLength(1);

    // A direct apply on a fresh instance starts the command and returns its job.
    await lidarr.close();
    lidarr = await startLidarrInstance();
    context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
    const fresh = await artistRecord();
    lidarr.proposeRenames(
      lidarr
        .trackFiles()
        .filter((file) => String(file.artistId) === recordedArtist)
        .slice(0, 1)
        .map((file) => ({
          artistId: file.artistId,
          albumId: file.albumId,
          trackNumbers: [1],
          trackFileId: file.id,
          existingPath: file.path,
          newPath: `${String(file.path)}.renamed`,
        })),
    );
    const applied = await change({ ...args, media: fresh.reference });
    expect(applied.status).toBe("ok");
    expect(applied.mutation?.job).toMatch(/^job_/u);
    expect(sent("POST", "command").map((request) => bodyOf(request).name)).toEqual(["RenameFiles"]);
  });

  it("previews one album's renames by its artist and the album", async () => {
    const album = await albumRecord(albumOne);
    const planned = await change({ intent: "rename", mode: "plan", media: album.reference });

    expect(planned.status).toBe("ok");
    expect(outcome(planned).warnings).toContain(
      "this instance proposes no rename for the selected record",
    );
    expect(sent("GET", "rename").map((request) => request.query)).toEqual([
      { artistId: recordedArtist, albumId: String(albumOne) },
    ]);
  });

  /**
   * A preview proposing a rename for every file of the recorded artist, across
   * both its albums, each proposal under the artist and album its file is
   * filed under: the instance held none, so these are built from recorded
   * track files, an unobserved state.
   */
  function proposeEveryFile(): readonly Record<string, unknown>[] {
    const files = lidarr.trackFiles().filter((file) => String(file.artistId) === recordedArtist);
    const proposals = files.map((file) => ({
      artistId: file.artistId,
      albumId: file.albumId,
      trackNumbers: [1],
      trackFileId: file.id,
      existingPath: file.path,
      newPath: `${String(file.path)}.renamed`,
    }));
    lidarr.proposeRenames(proposals);
    return proposals;
  }

  it("previews and renames exactly one album's files of an artist whose files span two", async () => {
    const album = await albumRecord(albumOne);
    const proposals = proposeEveryFile();
    const albumFiles = proposals
      .filter((proposal) => proposal.albumId === albumOne)
      .map((proposal) => proposal.trackFileId);
    expect(new Set(proposals.map((proposal) => proposal.albumId))).toEqual(
      new Set([albumOne, albumTwo]),
    );
    expect(albumFiles.length).toBeGreaterThan(0);
    expect(albumFiles.length).toBeLessThan(proposals.length);

    const planned = await change({ intent: "rename", mode: "plan", media: album.reference });
    expect(planned.status).toBe("ok");
    const disclosed = outcome(planned).warnings.filter((warning) => warning.startsWith("rename "));
    expect(disclosed).toHaveLength(albumFiles.length);

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("POST", "command")[0])).toEqual({
      name: "RenameFiles",
      artistId: Number(recordedArtist),
      files: albumFiles,
    });
  });

  it("refuses a rename plan once either previewed path changes only by whitespace, sending nothing", async () => {
    const artist = await artistRecord();
    for (const field of ["existingPath", "newPath"] as const) {
      const proposals = proposeEveryFile();
      const planned = await change({ intent: "rename", mode: "plan", media: artist.reference });
      expect(planned.status, field).toBe("ok");
      // The same preview with one path gaining a trailing space, a different
      // name on disk: an unobserved state.
      lidarr.proposeRenames(
        proposals.map((proposal, index) =>
          index === 0 ? { ...proposal, [field]: `${String(proposal[field])} ` } : proposal,
        ),
      );

      const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

      expect(errorCode(applied), field).toBe("stale_plan");
      expect(sent("POST", "command"), field).toEqual([]);
    }
  });

  it("refuses an album rename planned under one artist once the album is filed under another", async () => {
    const album = await albumRecord(albumOne);
    const proposals = proposeEveryFile();
    // The same proposals offered again under another recorded artist, so the
    // album moved there previews exactly what the plan disclosed.
    lidarr.proposeRenames([
      ...proposals,
      ...proposals
        .filter((proposal) => proposal.albumId === albumOne)
        .map((proposal) => ({ ...proposal, artistId: 1 })),
    ]);
    const planned = await change({ intent: "rename", mode: "plan", media: album.reference });
    expect(planned.status).toBe("ok");
    lidarr.patchAlbum(albumOne, { artistId: 1 });

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(sent("POST", "command")).toEqual([]);
  });

  it("refuses an artist move as not served, sending nothing", async () => {
    const artist = await artistRecord();
    const { rootFolder } = await configuration();
    const before = lidarr.requests.length;

    const result = await change({
      intent: "move_media",
      mode: "apply",
      media: artist.reference,
      rootFolder,
    });

    expect(errorCode(result)).toBe("unsupported_capability");
    expect(writesSince(before)).toEqual([]);
  });

  it("names a single album as the narrower selection when an artist proposes too many renames", async () => {
    const artist = await artistRecord();
    const [file] = lidarr
      .trackFiles()
      .filter((record) => String(record.artistId) === recordedArtist);
    // More proposals than one call may disclose, built from one recorded track
    // file under made-up file ids: an unobserved state.
    lidarr.proposeRenames(
      Array.from({ length: 51 }, (_, index) => ({
        artistId: file?.artistId,
        albumId: file?.albumId,
        trackNumbers: [1],
        trackFileId: 80_000 + index,
        existingPath: `${String(file?.path)}.${index}`,
        newPath: `${String(file?.path)}.${index}.renamed`,
      })),
    );

    const result = await change({ intent: "rename", mode: "plan", media: artist.reference });

    expect(errorCode(result)).toBe("invalid_input");
    expect(outcome(result).error?.message).toContain("select a single album instead");
  });
});

describe("the Lidarr plan-and-apply matrix", () => {
  it("refuses a plan whose album has since changed, sending nothing", async () => {
    const album = await albumRecord(albumOne);
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [album.reference],
      monitored: false,
    });
    lidarr.patchAlbum(albumOne, { monitored: false });
    const before = lidarr.requests.length;

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(writesSince(before)).toEqual([]);
  });

  it("answers a repeat from its receipt and sends the write once", async () => {
    const artist = await artistRecord();
    const args = {
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: false,
    };
    const first = await change(args);
    const second = await change(args);

    expect(first.mutation?.receipt?.reference).toBe(second.mutation?.receipt?.reference);
    expect(outcome(second).warnings).toContain(
      "this exact request already settled as succeeded in an earlier call; its receipt is returned and nothing was sent again",
    );
    expect(sent("PUT", `artist/${recordedArtist}`)).toHaveLength(1);
  });

  it("leaves a write whose answer was lost unknown, holds nothing back, and answers its repeat from the receipt", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const args = {
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: false,
    };
    lidarr.loseWriteAnswers(true);
    const lost = await change(args);
    lidarr.loseWriteAnswers(false);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    const repeated = await change(args);
    expect(repeated.mutation?.receipt?.reference).toBe(lost.mutation?.receipt?.reference);
    expect(sent("PUT", `artist/${recordedArtist}`)).toHaveLength(1);

    // Another write to the same artist is not held back by the lost one.
    const other = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [album.reference],
      monitored: false,
    });
    expect(other.status).toBe("ok");
  });

  it("carries nothing an instance's answer said into the result", async () => {
    const artist = await artistRecord();
    lidarr.fail({
      method: "PUT",
      route: `artist/${recordedArtist}`,
      status: 500,
      body: { message: "failed at http://user:secret-token@lidarr.example.invalid" },
    });
    const result = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: false,
    });

    expect(result.applications[0]?.items?.[0]?.status).toBe("error");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain(lidarr.apiKey);
    expect(serialized).not.toContain("127.0.0.1");
  });
});

describe("the Lidarr deletion matrix", () => {
  it("refuses at apply an artist deletion with its files once the artist's folder has changed", async () => {
    const artist = await artistRecord();
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [artist.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });
    // The artist re-pointed at another folder after planning: an unobserved state.
    heldArtist().path = "/media/example/elsewhere/example-3";
    const before = lidarr.requests.length;

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses at apply a track-file deletion once the file's path has changed", async () => {
    const [file] = await view({ view: "track_files", artist: (await artistRecord()).reference });
    const planned = await change({ intent: "delete_file", mode: "plan", files: [file?.reference] });
    const held = lidarr.trackFiles().find((record) => String(record.id) === file?.id);
    if (held === undefined) {
      throw new Error("Expected the recorded track file");
    }
    // The file recorded at another path after planning: an unobserved state.
    held.path = `${String(held.path)}.moved`;
    const before = lidarr.requests.length;

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(writesSince(before)).toEqual([]);
  });

  it("reports a track file deleted only once its deletion succeeded", async () => {
    const [file] = await view({ view: "track_files", artist: (await artistRecord()).reference });
    lidarr.fail({
      method: "DELETE",
      route: /^trackfile\//u,
      status: 409,
      body: { message: lidarr.apiKey },
    });

    const refused = await change({
      intent: "delete_file",
      mode: "apply",
      files: [file?.reference],
    });

    expect(refused.applications[0]?.items?.[0]?.status).toBe("error");
    expect(JSON.stringify(refused)).not.toContain(lidarr.apiKey);
    expect(JSON.stringify(refused)).not.toMatch(/deleted from disk by this change|was deleted/u);
  });

  it("refuses a mixed deletion with the album read's own error, keeping it recoverable", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const args = {
      intent: "delete_media",
      mode: "apply",
      items: [album.reference, artist.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    };

    lidarr.fail({ method: "GET", route: `album/${albumOne}`, status: 429, body: {}, times: 2 });
    const limited = await change(args);
    expect(outcome(limited).error).toMatchObject({ code: "rate_limit", recoverable: true });

    // A client whose deadline the album's read outlasts, on the same workflow
    // state so the references still resolve.
    context = createTestToolContext({
      environment: { ...lidarrInstanceEnvironment(lidarr), ARR_UPSTREAM_TIMEOUT_MS: "200" },
      state: context.state,
    });
    lidarr.fail({
      method: "GET",
      route: `album/${albumOne}`,
      status: 200,
      body: {},
      times: 2,
      delayMs: 1_000,
    });
    const timedOut = await change(args);
    expect(outcome(timedOut).error).toMatchObject({ code: "timeout", recoverable: true });
    expect(lidarr.writes).toEqual([]);
  });

  it("refuses a mixed deletion with the artist read's own error, not as the overlap", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const args = {
      intent: "delete_media",
      mode: "apply",
      items: [album.reference, artist.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    };

    lidarr.fail({
      method: "GET",
      route: `artist/${recordedArtist}`,
      status: 503,
      body: {},
      times: 3,
    });
    const unavailable = await change(args);
    // The read's own failure, not the overlap the selection would otherwise be.
    expect(outcome(unavailable).error?.code).toBe("unavailable_application");
    expect(outcome(unavailable).error?.message).not.toContain("name one or the other");

    // A client whose deadline the artist's read outlasts, on the same workflow
    // state so the references still resolve.
    context = createTestToolContext({
      environment: { ...lidarrInstanceEnvironment(lidarr), ARR_UPSTREAM_TIMEOUT_MS: "200" },
      state: context.state,
    });
    lidarr.fail({
      method: "GET",
      route: `artist/${recordedArtist}`,
      status: 200,
      body: {},
      times: 3,
      delayMs: 1_000,
    });
    const timedOut = await change(args);
    expect(outcome(timedOut).error).toMatchObject({ code: "timeout", recoverable: true });
    expect(lidarr.writes).toEqual([]);
  });

  it("refuses with a later artist's read failure, however many artists overlap their albums", async () => {
    const first = await artistRecord();
    const second = await artistRecord("18");
    const ownAlbum = await albumRecord(albumOne, first.reference);
    const movedAlbum = await albumRecord(albumTwo, first.reference);
    // A second artist holding one of the recorded albums: an unobserved state.
    lidarr.patchAlbum(albumTwo, { artistId: 18 });
    // A client whose deadline the second artist's read outlasts, on the same
    // workflow state so the references still resolve.
    context = createTestToolContext({
      environment: { ...lidarrInstanceEnvironment(lidarr), ARR_UPSTREAM_TIMEOUT_MS: "200" },
      state: context.state,
    });
    lidarr.fail({
      method: "GET",
      route: "artist/18",
      status: 200,
      body: {},
      times: 3,
      delayMs: 1_000,
    });

    const result = await change({
      intent: "delete_media",
      mode: "apply",
      items: [ownAlbum.reference, first.reference, movedAlbum.reference, second.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });

    expect(outcome(result).error).toMatchObject({ code: "timeout", recoverable: true });
    expect(lidarr.writes).toEqual([]);
  });
});

describe("Lidarr paths kept as written", () => {
  it("re-points an artist at a root folder whose path ends in a space, keeping both paths verbatim", async () => {
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "rootfolder")))
      .body as Record<string, unknown>[];
    const spaced = `${String(recorded[0]?.path)} `;
    // A root folder, and an artist folder, whose names end in a space: an
    // unobserved state.
    lidarr.replaceConfiguration(
      "rootfolder",
      recorded.map((folder, index) => (index === 0 ? { ...folder, path: spaced } : folder)),
    );
    const held = heldArtist();
    held.rootFolderPath = spaced;
    held.path = "/media/example/elsewhere/example-3 ";
    const artist = await artistRecord();
    if (artist.rootFolder === undefined) {
      throw new Error("Expected the artist's root folder reference");
    }

    const applied = await change({
      intent: "edit_media",
      mode: "apply",
      items: [artist.reference],
      changes: { rootFolder: artist.rootFolder.reference },
    });

    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("PUT", `artist/${recordedArtist}`)[0])).toMatchObject({
      rootFolderPath: spaced,
      path: `${spaced}/example-3 `,
    });
  });

  it("refuses at apply an album deletion with its files once one of its files has moved", async () => {
    const album = await albumRecord(albumOne);
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: true,
    });
    expect(planned.status).toBe("ok");
    const file = lidarr.trackFiles().find((record) => record.albumId === albumOne);
    if (file === undefined) {
      throw new Error("Expected a recorded track file of the album");
    }
    // The file recorded at another path after planning: an unobserved state.
    file.path = `${String(file.path)}.moved`;
    const before = lidarr.requests.length;

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(writesSince(before)).toEqual([]);
  });
});

describe("Lidarr disclosures over a selection naming one record twice", () => {
  it("counts an artist named twice once, in every effect of an edit", async () => {
    const artist = await artistRecord();
    const { metadataProfile } = await configuration();
    const requested = heldArtist().metadataProfileId;
    // The artist on the other recorded metadata profile: an unobserved state.
    heldArtist().metadataProfileId = requested === 1 ? 2 : 1;

    const planned = await change({
      intent: "edit_media",
      mode: "plan",
      items: [artist.reference, artist.reference],
      changes: { metadataProfile },
    });

    const said = summaries(planned).join("\n");
    expect(said).toContain("change the metadata profile of 1 record(s)");
    expect(said).toContain("for 1 artist record(s)");
    expect(said).toContain("refresh 1 artist record(s)");
    expect(said).not.toMatch(/\b2 (artist )?record/u);

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(sent("PUT", `artist/${recordedArtist}`)).toHaveLength(1);
  });

  it("counts an album named twice once in a deletion", async () => {
    const album = await albumRecord(albumOne);

    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [album.reference, album.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });

    expect(summaries(planned)).toEqual(
      expect.arrayContaining(["remove 1 record(s) from the library"]),
    );
  });

  it.each(["first", "last"])(
    "keeps failed duplicates as per-item errors when a valid deletion comes %s",
    async (order) => {
      const failed = (await albumRecord(albumOne)).reference;
      const valid = (await albumRecord(albumTwo)).reference;
      const first = order === "first";
      const items = first ? [valid, failed, failed] : [failed, failed, valid];
      const expected = [
        { reference: failed, error: { code: "stale_reference" } },
        { reference: failed, error: { code: "unexpected_response" } },
      ];
      const ok = { reference: valid, status: "ok" };
      const outcomes = first ? [ok, ...expected] : [...expected, ok];
      // Neither read gives us a deletion target. The failures differ, so
      // both observations must survive the comparison with a recorded plan.
      const fail = (status: number) =>
        lidarr.fail({ method: "GET", route: "album/63", status, body: {}, times: 1 });
      fail(404);
      fail(200);
      const planned = await change({
        intent: "delete_media",
        mode: "plan",
        items,
        deleteFiles: true,
        addImportListExclusion: false,
      });
      expect(outcome(planned).items).toMatchObject(outcomes);
      expect(planned.mutation?.plan).toBeDefined();
      expect(sent("DELETE", /./u)).toEqual([]);

      // Changing only the first error must still invalidate the plan.
      fail(404); // Advisory claim lookup.
      fail(200);
      fail(200);
      const stale = await change({ mode: "apply", plan: planned.mutation?.plan });
      expect(errorCode(stale)).toBe("stale_plan");
      expect(sent("DELETE", /./u)).toEqual([]);

      fail(404); // Advisory claim lookup.
      fail(404);
      fail(200);
      const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
      expect(outcome(applied).items).toMatchObject(outcomes);
      expect(sent("DELETE", /./u).map(({ route }) => route)).toEqual(["album/64"]);
    },
  );

  it("reports each missing album on direct apply when no deletion can be sent", async () => {
    const selected = (await albumRecord(albumOne)).reference;
    lidarr.fail({ method: "GET", route: "album/63", status: 404, body: {} });
    const result = await change({
      intent: "delete_media",
      mode: "apply",
      items: [selected, selected],
      deleteFiles: true,
      addImportListExclusion: false,
    });
    expect(outcome(result).items).toMatchObject([
      { reference: selected, error: { code: "stale_reference" } },
      { reference: selected, error: { code: "stale_reference" } },
    ]);
    expect(sent("DELETE", /./u)).toEqual([]);
  });

  for (const mode of ["plan", "apply"]) {
    it.each([1, 2])(
      `refuses to ${mode} a deletion when only duplicate read %i fails`,
      async (failedRead) => {
        const repeated = (await albumRecord(albumOne)).reference;
        const valid = (await albumRecord(albumTwo)).reference;
        let reads = 0;
        lidarr.onRequest(({ method, route }) => {
          if (method !== "GET" || route !== "album/63") return;
          if (++reads === failedRead + (mode === "apply" ? 1 : 0)) {
            lidarr.fail({ method, route, status: 404, body: {}, times: 1 });
          }
        });
        const result = await change({
          intent: "delete_media",
          mode,
          items: [repeated, valid, repeated],
          deleteFiles: true,
          addImportListExclusion: false,
        });
        expect(errorCode(result)).toBe("conflict");
        expect(result.mutation?.plan).toBeUndefined();
        expect(sent("DELETE", /./u)).toEqual([]);
      },
    );

    it.each(["folder", "album", "parent", "track path", "track id", "missing path"])(
      `refuses to ${mode} a duplicate deletion with inconsistent reads (%s)`,
      async (changeTo) => {
        const artist = changeTo === "folder";
        const selected = artist ? await artistRecord() : await albumRecord(albumOne);
        const file = lidarr.trackFiles().find((record) => record.albumId === albumOne);
        if (!file) throw new Error("Expected an album file");
        let reads = 0;
        lidarr.onRequest(({ method, route }) => {
          if (method !== "GET" || route !== (artist ? "artist/17" : "album/63")) return;
          if (++reads !== (mode === "apply" ? 3 : 2)) return;
          if (artist) heldArtist().path = "/music/changed";
          if (changeTo === "album") lidarr.patchAlbum(albumOne, { foreignAlbumId: newAlbum });
          if (changeTo === "parent") lidarr.patchAlbum(albumOne, { artistId: 18 });
          if (changeTo === "track path") file.path = "/music/changed/song.flac";
          if (changeTo === "track id") file.id = 9999;
          if (changeTo === "missing path") delete file.path;
        });
        const result = await change({
          intent: "delete_media",
          mode,
          items: [selected.reference, selected.reference],
          deleteFiles: true,
          addImportListExclusion: false,
        });
        expect(errorCode(result)).toBe("conflict");
        expect(result.mutation?.plan).toBeUndefined();
        expect(sent("DELETE", /./u)).toEqual([]);
      },
    );
  }

  it("plans and applies a repeated album deletion with consistent files once", async () => {
    const selected = await albumRecord(albumOne);
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [selected.reference, selected.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });
    expect(planned.status).toBe("ok");
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(outcome(applied).items).toHaveLength(2);
    expect(sent("DELETE", "album/63")).toHaveLength(1);
  });

  it("fingerprints an album's files whatever order the instance lists them in", async () => {
    const album = await albumRecord(albumOne);
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: true,
    });
    // The same files listed in the other order: an unobserved state.
    const files = lidarr.trackFiles() as Record<string, unknown>[];
    files.reverse();

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(applied.status).toBe("ok");
    expect(sent("DELETE", `album/${albumOne}`)).toHaveLength(1);
  });
});

describe("what a Lidarr monitoring change or edit rests on", () => {
  it("keeps an edit's plan valid when its metadata profile is only renamed", async () => {
    const artist = await artistRecord();
    const { metadataProfile } = await configuration();
    const requested = heldArtist().metadataProfileId;
    // The artist on the other recorded metadata profile, so the edit changes it.
    heldArtist().metadataProfileId = requested === 1 ? 2 : 1;
    const planned = await change({
      intent: "edit_media",
      mode: "plan",
      items: [artist.reference],
      changes: { metadataProfile },
    });
    expect(planned.status).toBe("ok");
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "metadataprofile")))
      .body as Record<string, unknown>[];
    // The same profiles under other display names, which no plan shows: an
    // unobserved state.
    lidarr.replaceConfiguration(
      "metadataprofile",
      recorded.map((profile) => ({ ...profile, name: `${String(profile.name)} renamed` })),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("PUT", `artist/${recordedArtist}`)[0])).toMatchObject({
      metadataProfileId: requested,
    });
  });

  it("refuses a monitoring plan once an album moves between two of the artists it touches", async () => {
    const artist = await artistRecord();
    // A third recorded album filed under another recorded artist, so the
    // selection touches two artists that both stay touched whichever of them
    // the first album is under: an unobserved state.
    lidarr.patchAlbum(65, { artistId: 1 });
    const moving = await albumRecord(albumOne, artist.reference);
    const staying = await albumRecord(albumTwo, artist.reference);
    const elsewhere = await albumRecord(65, (await artistRecord("1")).reference);
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [moving.reference, staying.reference, elsewhere.reference],
      monitored: false,
    });
    expect(planned.status).toBe("ok");
    // The first album filed under the other selected artist since.
    lidarr.patchAlbum(albumOne, { artistId: 1 });
    const before = lidarr.requests.length;

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses an album that names no usable artist, and still changes the album beside it", async () => {
    // An album record naming no artist, an artist id of zero, or one that is
    // not a number: unobserved states, each on an instance of its own.
    for (const artistId of [undefined, 0, "seventeen"]) {
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
      const artist = await artistRecord();
      const named = await albumRecord(albumOne, artist.reference);
      const other = await albumRecord(albumTwo, artist.reference);
      lidarr.patchAlbum(albumOne, { artistId });
      const args = {
        intent: "set_monitoring",
        items: [named.reference, other.reference],
        monitored: false,
      };

      const planned = await change({ ...args, mode: "plan" });
      expect(
        planned.applications[0]?.items?.map((item) => item.error?.code),
        String(artistId),
      ).toEqual(["conflict", undefined]);

      const before = lidarr.requests.length;
      const applied = await change({ ...args, mode: "apply" });
      expect(
        applied.applications[0]?.items?.map((item) => item.status),
        String(artistId),
      ).toEqual(["error", "ok"]);
      expect(
        writesSince(before).map((write) => [write.route, write.body]),
        String(artistId),
      ).toEqual([["album/monitor", { albumIds: [albumTwo], monitored: false }]]);
    }
  });

  it("refuses a root folder named by its id that reports no path, writing nothing", async () => {
    const artist = await artistRecord();
    const observed = await call(observeTool, {
      domain: "root_folders",
      applications: ["lidarr"],
    });
    const folder = (outcome(observed).data as { records?: { reference: string }[] }).records?.[0];
    if (folder === undefined) {
      throw new Error("Expected the recorded root folder");
    }
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "rootfolder")))
      .body as Record<string, unknown>[];
    // The same root folder reporting no path: an unobserved state.
    lidarr.replaceConfiguration(
      "rootfolder",
      recorded.map(({ path: _path, ...rest }) => rest),
    );
    const args = {
      intent: "edit_media",
      items: [artist.reference],
      changes: { rootFolder: folder.reference },
    };

    for (const mode of ["plan", "apply"]) {
      const result = await change({ ...args, mode });
      expect(errorCode(result), mode).toBe("unexpected_response");
    }
    expect(sent("PUT", `artist/${recordedArtist}`)).toEqual([]);
  });
});

describe("Lidarr deletions that need a path the instance does not report", () => {
  it("refuses an artist deletion with its files when the artist reports no path", async () => {
    const artist = await artistRecord();
    // The artist record with its path taken off, or null: unobserved states.
    for (const path of [undefined, null]) {
      heldArtist().path = path;
      const before = lidarr.requests.length;
      const result = await change({
        intent: "delete_media",
        mode: "plan",
        items: [artist.reference],
        deleteFiles: true,
        addImportListExclusion: false,
      });
      expect(result.applications[0]?.items?.[0]?.error?.code, String(path)).toBe(
        "unexpected_response",
      );
      expect(writesSince(before), String(path)).toEqual([]);
    }
  });

  it("refuses an album deletion with its files when one of its files reports no path", async () => {
    const album = await albumRecord(albumOne);
    const file = lidarr.trackFiles().find((record) => record.albumId === albumOne);
    if (file === undefined) {
      throw new Error("Expected a recorded track file of the album");
    }
    for (const path of [undefined, null]) {
      file.path = path;
      const result = await change({
        intent: "delete_media",
        mode: "apply",
        items: [album.reference],
        deleteFiles: true,
        addImportListExclusion: true,
      });
      expect(result.applications[0]?.items?.[0]?.error?.code, String(path)).toBe(
        "unexpected_response",
      );
    }
    expect(sent("DELETE", `album/${albumOne}`)).toEqual([]);
  });

  it("refuses a track-file deletion when the file reports no path", async () => {
    const [published] = await view({
      view: "track_files",
      artist: (await artistRecord()).reference,
    });
    const file = lidarr.trackFiles().find((record) => String(record.id) === published?.id);
    if (file === undefined) {
      throw new Error("Expected the recorded track file");
    }
    for (const path of [undefined, null]) {
      file.path = path;
      const result = await change({
        intent: "delete_file",
        mode: "apply",
        files: [published?.reference],
      });
      expect(result.applications[0]?.items?.[0]?.error?.code, String(path)).toBe(
        "unexpected_response",
      );
    }
    expect(sent("DELETE", /^trackfile\//u)).toEqual([]);
  });
});

/** One apply's hold on its claims: the keys it held, as it named them and sorted, and when. */
interface Hold {
  readonly requested: readonly string[];
  readonly keys: readonly string[];
  readonly started: number;
  ended?: number;
}

/**
 * A context on the test's own state — the one its references were minted
 * into — whose title locks record every set of claims an apply asks for, and
 * every one it holds, and when.
 */
function recordingContext(): { context: ToolContext; asked: string[][]; holds: Hold[] } {
  const state = context.state;
  const asked: string[][] = [];
  const holds: Hold[] = [];
  let tick = 0;
  const titleLocks: TitleLocks = {
    run: state.titleLocks.run,
    runAll(keys, action) {
      asked.push([...keys]);
      return state.titleLocks.runAll(keys, async () => {
        tick += 1;
        const hold: Hold = { requested: [...keys], keys: [...keys].sort(), started: tick };
        holds.push(hold);
        try {
          return await action();
        } finally {
          tick += 1;
          hold.ended = tick;
        }
      });
    },
    get size() {
      return state.titleLocks.size;
    },
  };
  return {
    context: createTestToolContext({
      environment: lidarrInstanceEnvironment(lidarr),
      state: { ...state, titleLocks },
    }),
    asked,
    holds,
  };
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for `condition`, failing the test if it does not hold within a second. */
async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (condition()) {
      return;
    }
    await pause(5);
  }
  throw new Error("The awaited request never reached the instance");
}

describe("one writer per artist", () => {
  /** A recorded artist's claim, as every toolset keys it. */
  function claimOf(id: number): string {
    const artist = lidarr.artists().find((record) => record.id === id);
    return titleLockKey("artist", String(artist?.foreignArtistId));
  }

  it("runs two overlapping edits of one artist one after the other, so neither undoes the other", async () => {
    const artist = await artistRecord();
    const edit = (changes: Record<string, unknown>) =>
      change({ intent: "edit_media", mode: "apply", items: [artist.reference], changes });
    lidarr.delayWrites(40);

    const results = await Promise.all([
      edit({ monitorNewItems: "none" }),
      edit({ monitored: false }),
    ]);

    expect(results.map((result) => result.status)).toEqual(["ok", "ok"]);
    // Each sent the whole record as it stood once the other had written it.
    expect(heldArtist()).toMatchObject({ monitorNewItems: "none", monitored: false });
    expect(context.state.titleLocks.size).toBe(0);
  });

  it("takes one claim for an artist whose id two records spell in different case and spacing", async () => {
    // Two recorded artists naming one MusicBrainz id, written once in lower
    // case and once upper-cased and padded: an unobserved state.
    const id = "00000000-0000-4000-8000-0000000000ab";
    heldArtist().foreignArtistId = id;
    const other = lidarr.artists().find((record) => record.id === 18);
    if (other === undefined) {
      throw new Error("Expected a second recorded artist");
    }
    other.foreignArtistId = `  ${id.toUpperCase()} `;
    const [first, second] = [await artistRecord(), await artistRecord("18")];
    const recording = recordingContext();
    lidarr.delayWrites(40);

    const results = await Promise.all(
      [first, second].map((artist) =>
        change(
          { intent: "set_monitoring", mode: "apply", items: [artist.reference], monitored: false },
          recording.context,
        ),
      ),
    );

    expect(results.map((result) => result.status)).toEqual(["ok", "ok"]);
    const holds = [...recording.holds].sort((a, b) => a.started - b.started);
    expect(holds.map((hold) => hold.keys)).toEqual([[`artist:${id}`], [`artist:${id}`]]);
    // One claim: the second hold began only once the first had ended.
    expect(holds[1]?.started).toBeGreaterThan(holds[0]?.ended ?? Number.POSITIVE_INFINITY);
  });

  /**
   * Moves the album to each artist in turn, one move per read of it after the
   * first: an album filed under another artist between two reads, which no
   * recorded instance did.
   */
  function moveAlbumOnRead(...artistIds: readonly number[]): void {
    let reads = 0;
    lidarr.onRequest((request) => {
      if (request.method !== "GET" || request.route !== `album/${albumOne}`) {
        return;
      }
      reads += 1;
      const artistId = artistIds[reads - 2];
      if (artistId !== undefined) {
        lidarr.patchAlbum(albumOne, { artistId });
      }
    });
  }

  it("takes the claim of the artist an album moved to while its claim was found, and changes it", async () => {
    const album = await albumRecord(albumOne);
    moveAlbumOnRead(18);
    const recording = recordingContext();
    const before = lidarr.requests.length;

    const result = await change(
      { intent: "set_monitoring", mode: "apply", items: [album.reference], monitored: false },
      recording.context,
    );

    expect(result.status).toBe("ok");
    expect(recording.holds.map((hold) => hold.keys)).toEqual([
      [claimOf(17)],
      [claimOf(17), claimOf(18)].sort(),
    ]);
    expect(writesSince(before).map((write) => write.route)).toEqual(["album/monitor"]);
  });

  it("refuses as conflict, sending nothing, when the album moves again under the new claims", async () => {
    const album = await albumRecord(albumOne);
    moveAlbumOnRead(18, 19);
    const recording = recordingContext();
    const before = lidarr.requests.length;

    const result = await change(
      { intent: "set_monitoring", mode: "apply", items: [album.reference], monitored: false },
      recording.context,
    );

    expect(errorCode(result)).toBe("conflict");
    expect(recording.holds).toHaveLength(2);
    expect(writesSince(before)).toEqual([]);
    expect(context.state.titleLocks.size).toBe(0);
  });

  it("waits for a removal of the artist, and holds one back while it writes", async () => {
    const artist = await artistRecord();
    // The key a `media` removal of this artist takes, from another spelling.
    const removal = titleLockKey(
      "artist",
      `  ${String(heldArtist().foreignArtistId).toUpperCase()} `,
    );
    const edit = (changes: Record<string, unknown>) =>
      change({ intent: "edit_media", mode: "apply", items: [artist.reference], changes });

    let release: () => void = () => undefined;
    const removing = context.state.titleLocks.run(
      removal,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const blocked = edit({ monitored: false });
    await pause(50);
    expect(sent("PUT", `artist/${recordedArtist}`)).toEqual([]);
    release();
    await removing;
    expect((await blocked).status).toBe("ok");
    expect(sent("PUT", `artist/${recordedArtist}`)).toHaveLength(1);

    lidarr.delayWrites(40);
    const writing = edit({ monitorNewItems: "none" });
    await until(() => sent("PUT", `artist/${recordedArtist}`).length === 2);
    // Started while the write is held back, the removal reads only once it landed.
    const seen = await context.state.titleLocks.run(
      removal,
      async () => heldArtist().monitorNewItems,
    );
    expect((await writing).status).toBe("ok");
    expect(seen).toBe("none");
  });

  it("answers two overlapping applies of one plan from one receipt, writing once", async () => {
    const artist = await artistRecord();
    const planned = await change({
      intent: "edit_media",
      mode: "plan",
      items: [artist.reference],
      changes: { monitorNewItems: "none" },
    });
    expect(planned.status).toBe("ok");
    const apply = { mode: "apply", plan: planned.mutation?.plan };
    const recording = recordingContext();
    // The first apply's read under its claim — the second read of the artist,
    // after the one that found the claim — is held until the test answers it,
    // so the first has neither begun its receipt nor written.
    let answer: () => void = () => undefined;
    let reads = 0;
    lidarr.onRequest((request) => {
      if (request.method !== "GET" || request.route !== `artist/${recordedArtist}`) {
        return undefined;
      }
      reads += 1;
      return reads !== 2
        ? undefined
        : new Promise<void>((resolve) => {
            answer = resolve;
          });
    });
    const before = lidarr.requests.length;

    const first = change(apply, recording.context);
    await until(() => reads === 2);
    // The second finds no receipt and waits for the claim the first holds.
    const second = change(apply, recording.context);
    await until(() => recording.asked.length === 2);
    expect(recording.holds).toHaveLength(1);
    expect(writesSince(before)).toEqual([]);
    answer();
    const results = await Promise.all([first, second]);

    // Under the claim the second finds the first's receipt, rather than a
    // stale plan.
    expect(results.map((result) => result.status)).toEqual(["ok", "ok"]);
    expect(writesSince(before)).toHaveLength(1);
    expect(results[1]?.mutation?.receipt).toEqual(results[0]?.mutation?.receipt);
    expect(results[0]?.mutation?.receipt?.state).toBe("succeeded");
    expect(
      results.map((result) =>
        outcome(result).warnings.includes(
          "this exact request already settled as succeeded in an earlier call; its receipt is returned and nothing was sent again",
        ),
      ),
    ).toEqual([false, true]);
  });

  it("finds a selection's claims four items at a time, in item order whichever answers first", async () => {
    const ids = [17, 18, 19, 20, 21, 22];
    const artists: Published[] = [];
    for (const id of ids) {
      artists.push(await artistRecord(String(id)));
    }
    const recording = recordingContext();
    // Every artist read is held back until the test answers it, the first
    // batch in reverse order.
    const held: (() => void)[] = [];
    let holding = true;
    lidarr.onRequest((request) =>
      holding && request.method === "GET" && /^artist\/\d+$/u.test(request.route)
        ? new Promise<void>((resolve) => held.push(resolve))
        : undefined,
    );

    const writing = change(
      {
        intent: "set_monitoring",
        mode: "apply",
        items: artists.map((artist) => artist.reference),
        monitored: false,
      },
      recording.context,
    );
    await until(() => held.length === 4);
    await pause(30);
    expect(held).toHaveLength(4);
    holding = false;
    for (const answer of held.reverse()) {
      answer();
      await pause(5);
    }

    expect((await writing).status).toBe("ok");
    expect(recording.holds.map((hold) => hold.requested)).toEqual([ids.map(claimOf)]);
  });

  it("refuses a selection whose two reads of one artist name different ids, sending nothing", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const id = String(heldArtist().foreignArtistId);
    const other = "00000000-0000-4000-8000-0000000000cd";
    // Under the claim, the artist's own read answers another id and the read
    // of it as the album's artist answers the claimed one again: an unobserved
    // state, an artist whose id moved and moved back between two reads.
    let reads = 0;
    lidarr.onRequest((request) => {
      if (request.method !== "GET" || request.route !== `artist/${recordedArtist}`) {
        return undefined;
      }
      reads += 1;
      if (reads === 2) {
        heldArtist().foreignArtistId = other;
      } else if (reads === 3) {
        heldArtist().foreignArtistId = id;
      }
      return undefined;
    });
    const before = lidarr.requests.length;

    const result = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference, album.reference],
      monitored: false,
    });

    expect(reads).toBe(3);
    expect(errorCode(result)).toBe("conflict");
    expect(writesSince(before)).toEqual([]);
  });

  it("claims no artist for an item the intent refuses by its kind", async () => {
    const album = await albumRecord(albumOne);
    const other = await artistRecord("18");
    const recording = recordingContext();

    const result = await change(
      {
        intent: "edit_media",
        mode: "apply",
        items: [album.reference, other.reference],
        changes: { monitored: false },
      },
      recording.context,
    );

    expect(result.applications[0]?.items?.map((item) => item.error?.code)).toEqual([
      "unsupported_capability",
      undefined,
    ]);
    expect(recording.asked).toEqual([[claimOf(18)]]);
  });

  it("holds no claim once a write is refused, fails upstream, or names an artist it cannot key", async () => {
    const artist = await artistRecord();
    const write = (monitored: boolean) =>
      change({ intent: "set_monitoring", mode: "apply", items: [artist.reference], monitored });

    lidarr.rearm(Number(recordedArtist));
    expect(errorCode(await write(false))).toBe("conflict");
    expect(context.state.titleLocks.size).toBe(0);
    lidarr.settle(Number(recordedArtist));

    lidarr.fail({
      method: "PUT",
      route: `artist/${recordedArtist}`,
      status: 500,
      body: {},
      times: 1,
    });
    expect((await write(false)).status).toBe("error");
    expect(context.state.titleLocks.size).toBe(0);

    // An artist record naming no MusicBrainz id: an unobserved state.
    const id = heldArtist().foreignArtistId;
    delete heldArtist().foreignArtistId;
    const unkeyed = await write(true);
    expect(unkeyed.applications[0]?.items?.[0]?.error?.code).toBe("unexpected_response");
    expect(context.state.titleLocks.size).toBe(0);

    heldArtist().foreignArtistId = id;
    expect((await write(true)).status).toBe("ok");
    expect(context.state.titleLocks.size).toBe(0);
  });
});

describe("Lidarr deletions under the per-artist claim", () => {
  /** The recorded artist's claim, as every toolset keys it. */
  function artistClaim(): string {
    return titleLockKey("artist", String(heldArtist().foreignArtistId));
  }

  it("runs an album's monitoring change and its deletion one after the other, the deletion reading the change", async () => {
    const album = await albumRecord(albumOne);
    // What the album's monitoring was each time it was read.
    const seen: unknown[] = [];
    lidarr.onRequest((request) => {
      if (request.method === "GET" && request.route === `album/${albumOne}`) {
        seen.push(lidarr.albums().find((record) => record.id === albumOne)?.monitored);
      }
      return undefined;
    });
    lidarr.delayWrites(40);

    const monitoring = change({
      intent: "set_monitoring",
      mode: "apply",
      items: [album.reference],
      monitored: false,
    });
    await until(() => sent("PUT", "album/monitor").length === 1);
    const reads = seen.length;
    const deleting = change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });
    const [monitored, deleted] = await Promise.all([monitoring, deleting]);

    expect(monitored.status).toBe("ok");
    expect(deleted.status).toBe("ok");
    // The deletion's last read of the album, under the claim, came after the
    // monitoring change had landed.
    expect(seen.slice(reads).at(-1)).toBe(false);
    expect(lidarr.writes.map((write) => `${write.method} ${write.route}`)).toEqual([
      "PUT album/monitor",
      `DELETE album/${albumOne}`,
    ]);
  });

  it("runs an artist deletion and a deletion of one of its albums one after the other", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const claim = artistClaim();
    const recording = recordingContext();
    lidarr.delayWrites(40);
    const deletion = (items: readonly string[]) =>
      change(
        {
          intent: "delete_media",
          mode: "apply",
          items,
          deleteFiles: false,
          addImportListExclusion: true,
        },
        recording.context,
      );

    const deletingArtist = deletion([artist.reference]);
    await until(() => sent("DELETE", `artist/${recordedArtist}`).length === 1);
    const deletingAlbum = deletion([album.reference]);
    const [artistResult, albumResult] = await Promise.all([deletingArtist, deletingAlbum]);

    expect(artistResult.status).toBe("ok");
    // The album's deletion read it once the artist's had removed it with its
    // albums, and sent nothing for it.
    expect(albumResult.applications[0]?.items?.[0]?.status).toBe("error");
    expect(sent("DELETE", `album/${albumOne}`)).toEqual([]);
    expect(recording.holds.map((hold) => hold.keys)).toEqual([[claim], [claim]]);
    expect(recording.holds[1]?.started).toBeGreaterThan(
      recording.holds[0]?.ended ?? Number.POSITIVE_INFINITY,
    );
  });

  it("claims the artist of a track file's album and of a renamed record", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const [file] = await view({ view: "track_files", artist: artist.reference });
    const recording = recordingContext();

    const deleted = await change(
      { intent: "delete_file", mode: "apply", files: [file?.reference] },
      recording.context,
    );
    expect(deleted.status).toBe("ok");
    for (const media of [artist.reference, album.reference]) {
      const renamed = await change({ intent: "rename", mode: "apply", media }, recording.context);
      expect(renamed.status, media).toBe("ok");
    }
    expect(recording.holds.map((hold) => hold.keys)).toEqual([
      [artistClaim()],
      [artistClaim()],
      [artistClaim()],
    ]);
  });

  it("holds no claim once a deletion is refused or fails", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const [file] = await view({ view: "track_files", artist: artist.reference });

    const overlapping = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference, artist.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });
    expect(errorCode(overlapping)).toBe("invalid_input");
    expect(context.state.titleLocks.size).toBe(0);

    lidarr.fail({ method: "DELETE", route: /^trackfile\//u, status: 409, body: {}, times: 1 });
    const refused = await change({
      intent: "delete_file",
      mode: "apply",
      files: [file?.reference],
    });
    expect(refused.mutation?.receipt?.state).toBe("failed");
    expect(context.state.titleLocks.size).toBe(0);

    lidarr.fail({ method: "DELETE", route: `album/${albumOne}`, status: 500, body: {}, times: 1 });
    const failed = await change({
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });
    expect(failed.applications[0]?.items?.[0]?.status).toBe("error");
    expect(context.state.titleLocks.size).toBe(0);

    const deleted = await change({
      intent: "delete_media",
      mode: "apply",
      items: [artist.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });
    expect(deleted.status).toBe("ok");
    expect(context.state.titleLocks.size).toBe(0);
  });
});

describe("adding a Lidarr artist", () => {
  it("sends the lookup's artist with the caller's profiles, root folder, and add options", async () => {
    const result = await change(await addArgs(newArtist, "artist", { monitorNewItems: "new" }));

    expect(result.status, JSON.stringify(outcome(result).error)).toBe("ok");
    expect(result.mutation?.receipt?.state).toBe("succeeded");
    const [posted, ...more] = sent("POST", "artist");
    expect(more).toEqual([]);
    expect(bodyOf(posted)).toMatchObject({
      foreignArtistId: newArtist,
      qualityProfileId: 1,
      metadataProfileId: 1,
      rootFolderPath: "/media/example/example-1/example-2",
      monitored: true,
      monitorNewItems: "new",
      addOptions: {
        monitor: "all",
        albumsToMonitor: [],
        monitored: true,
        searchForMissingAlbums: false,
      },
    });
    expect(heldBy(newArtist).addOptions).toBeDefined();
  });

  it("sends new-album monitoring none when the caller names none, and says so in the plan", async () => {
    const planned = await change(await addArgs(newArtist, "artist", { mode: "plan" }));
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/with album monitoring all and new-album monitoring none$/u),
      ]),
    );
    expect(disclosure(planned)).toContain("re-reads");

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("POST", "artist")[0]).monitorNewItems).toBe("none");
  });

  it("plans an artist add with monitor none as adding an unmonitored artist", async () => {
    const planned = await change(
      await addArgs(newArtist, "artist", { monitor: "none", mode: "plan" }),
    );

    expect(summaries(planned)).toEqual(
      expect.arrayContaining([expect.stringContaining("unmonitored")]),
    );
    expect(sent("POST", "artist")).toEqual([]);

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("POST", "artist")[0])).toMatchObject({
      monitored: false,
      addOptions: { monitor: "none", albumsToMonitor: [], monitored: false },
    });
  });

  it("accepts the selections only Lidarr models", async () => {
    for (const monitor of ["latest", "first"]) {
      const planned = await change(await addArgs(newArtist, "artist", { monitor, mode: "plan" }));
      expect(planned.status, monitor).toBe("ok");
      expect(summaries(planned).join("\n"), monitor).toContain(`with album monitoring ${monitor}`);
    }
  });

  it("requires a metadata profile and sends nothing without one", async () => {
    const { metadataProfile: _omitted, ...args } = await addArgs(newArtist, "artist");
    const before = lidarr.requests.length;

    const result = await change(args);

    expect(errorCode(result)).toBe("invalid_input");
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses an artist the library holds, by the lookup's marker or by asking the library", async () => {
    const held = String(heldArtist().foreignArtistId);
    expect(errorCode(await change(await addArgs(held, "artist")))).toBe("conflict");

    // The library holding the candidate's artist while the lookup, matching
    // another spelling of its id, calls it new: an unobserved state, the
    // recorded candidate answered without the library's id.
    const args = await addArgs(newArtist, "artist");
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "artist/lookup")))
      .body as Record<string, unknown>[];
    heldArtist().foreignArtistId = newArtist;
    lidarr.fail({
      method: "GET",
      route: "artist/lookup",
      status: 200,
      body: recorded.filter((record) => record.foreignArtistId === newArtist),
    });

    expect(errorCode(await change(args))).toBe("conflict");
    expect(sent("GET", "artist").some((request) => request.query.mbId === newArtist)).toBe(true);
    expect(sent("POST", "artist")).toEqual([]);
  });
});

describe("adding a Lidarr album of a new artist", () => {
  it("publishes the parent during queueing and validation and clears it after apply", async () => {
    const args = await addArgs(newAlbum, "album");
    const { titleLocks } = context.state;
    const run = titleLocks.run;
    const hints: (string[] | undefined)[] = [];
    titleLocks.run = (key, action) => {
      hints.push(addingParents(titleLocks, "album", newAlbum));
      return run(key, action);
    };
    lidarr.onRequest(({ route }) => {
      if (route === "album/lookup") hints.push(addingParents(titleLocks, "album", newAlbum));
    });
    expect((await change(args)).status).toBe("ok");
    expect(hints).toEqual([[], [newAlbumArtist], [newAlbumArtist]]);
    expect(addingParents(titleLocks, "album", newAlbum)).toEqual([]);
  });

  it("sends the album monitored, nesting its artist monitored with only that album to monitor", async () => {
    for (const monitor of ["none", "all", "future", "missing", "existing", "latest", "first"]) {
      // A fresh library for each choice, so each add is of a new artist.
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });

      const result = await change(await addArgs(newAlbum, "album", { monitor }));
      expect(result.status, monitor).toBe("ok");
      const [posted, ...more] = sent("POST", "album");
      expect(more, monitor).toEqual([]);
      const body = bodyOf(posted);
      expect(body, monitor).toMatchObject({
        foreignAlbumId: newAlbum,
        monitored: true,
        addOptions: { searchForNewAlbum: false },
        artist: {
          foreignArtistId: newAlbumArtist,
          qualityProfileId: 1,
          metadataProfileId: 1,
          rootFolderPath: "/media/example/example-1/example-2",
          monitored: true,
          monitorNewItems: "none",
          addOptions: {
            monitor: "all",
            albumsToMonitor: [newAlbum],
            monitored: true,
            searchForMissingAlbums: false,
          },
        },
      });
      // No album add ever sends `none`, which would leave the artist
      // unmonitored, or no album named, which would leave every album so.
      expect(JSON.stringify(body), monitor).not.toContain('"monitor":"none"');
      expect(sent("POST", "artist"), monitor).toEqual([]);
    }
  });

  it("names the album in albumsToMonitor as Lidarr stores it, so the first scan leaves it monitored", async () => {
    // The album's id written padded and upper-cased by the metadata source:
    // an unobserved state built from the recorded candidate.
    await editAlbumCandidate(newAlbum, (record) => ({
      ...record,
      foreignAlbumId: ` ${newAlbum.toUpperCase()} `,
    }));

    const result = await change(await addArgs(newAlbum, "album"));

    expect(result.status).toBe("ok");
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({
      addOptions: { albumsToMonitor: [newAlbum] },
    });
    const artist = heldBy(newAlbumArtist);
    lidarr.scan(Number(artist.id));
    expect(artist.addOptions).toBeUndefined();
    expect(lidarr.albums().find((album) => album.foreignAlbumId === newAlbum)?.monitored).toBe(
      true,
    );
  });

  it("plans the artist it adds, the exclusion removal, and the metadata re-read", async () => {
    const planned = await change(
      await addArgs(newAlbum, "album", { mode: "plan", monitorNewItems: "all" }),
    );

    expect(planned.status).toBe("ok");
    const said = disclosure(planned);
    expect(said).toContain("add the album");
    expect(said).toMatch(/add its artist “[^”]+” to the library, monitored, with only/u);
    expect(said).toContain("new-album monitoring all");
    expect(said).toContain("remove any import-list exclusion");
    expect(said).toMatch(/re-reads .+ from its metadata service/u);
    expect(sent("POST", "album")).toEqual([]);
    // The artist the plan names is fingerprinted beside the album.
    expect(planned.mutation?.readSet?.map((entry) => entry.key)).toEqual(
      expect.arrayContaining([`artist:${newAlbumArtist}`, expect.stringMatching(/^lookup:/u)]),
    );
  });

  it("refuses an album the library already holds, wherever it is filed, pointing at its monitoring", async () => {
    const held = String(lidarr.albums().find((album) => album.id === albumOne)?.foreignAlbumId);
    const args = await addArgs(held, "album");
    // The lookup offering the held album's id without the library's marker,
    // padded and with a new artist nested: an unobserved state, built from a
    // recorded candidate.
    const recorded = (await recordedAlbumCandidates()).find(
      (record) => record.foreignAlbumId === newAlbum,
    );
    const { id: _id, ...unmarked } = recorded ?? {};
    lidarr.fail({
      method: "GET",
      route: "album/lookup",
      status: 200,
      body: [{ ...unmarked, foreignAlbumId: ` ${held} `, artistId: 0 }],
    });

    const result = await change(args);

    expect(errorCode(result)).toBe("conflict");
    expect(outcome(result).error?.remediation).toContain("set_monitoring");
    expect(sent("GET", "album").map((request) => request.query.foreignAlbumId)).toContain(held);
    expect(writesSince(0)).toEqual([]);
  });

  it("reports a 503 naming the metadata service as metadata_unavailable, and any other 503 as unexpected", async () => {
    const args = await addArgs(newAlbum, "album");
    lidarr.fail({
      method: "POST",
      route: "album",
      status: 503,
      body: {
        message: "Unable to communicate with LidarrAPI. Service temporarily unavailable (503).",
      },
      times: 1,
    });
    const failed = await change(args);
    expect(errorCode(failed)).toBe("metadata_unavailable");
    // A request whose answer named the metadata service may still have been
    // acted on, so the receipt stays open rather than licensing a resend.
    expect(failed.mutation?.receipt?.state).toBe("outcome_unknown");

    const other = await addArgs(otherNewAlbum, "album");
    lidarr.fail({
      method: "POST",
      route: "album",
      status: 503,
      body: { message: "Service Unavailable" },
      times: 1,
    });
    expect(errorCode(await change(other))).toBe("unexpected_response");
  });
});

describe("what a Lidarr add that creates an artist rests on", () => {
  it("keeps the plan valid when its quality profile or tags are only renamed", async () => {
    // A tag on the instance, which the recorded one held none of: an
    // unobserved state.
    lidarr.replaceConfiguration("tag", [{ id: 1, label: "example-tag" }]);
    const observed = await call(observeTool, { domain: "tags", applications: ["lidarr"] });
    const tag = (outcome(observed).data as { records?: { reference: string }[] }).records?.[0];
    const profiles = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "qualityprofile")))
      .body as Record<string, unknown>[];

    for (const [lookup, kind] of [
      [newArtist, "artist"],
      [newAlbum, "album"],
    ] as const) {
      lidarr.replaceConfiguration("qualityprofile", profiles);
      lidarr.replaceConfiguration("tag", [{ id: 1, label: "example-tag" }]);
      const planned = await change(
        await addArgs(lookup, kind, { mode: "plan", tags: [tag?.reference] }),
      );
      expect(planned.status, kind).toBe("ok");

      // Both renamed, neither disclosed nor sent by name.
      lidarr.replaceConfiguration(
        "qualityprofile",
        profiles.map((profile) => ({ ...profile, name: `${String(profile.name)} renamed` })),
      );
      lidarr.replaceConfiguration("tag", [{ id: 1, label: "example-tag-renamed" }]);

      const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
      expect(applied.status, kind).toBe("ok");
    }
    expect(bodyOf(sent("POST", "artist")[0])).toMatchObject({ qualityProfileId: 1, tags: [1] });
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({ tags: [1] });
  });

  it("makes the plan stale when its root folder's path changes", async () => {
    const planned = await change(await addArgs(newArtist, "artist", { mode: "plan" }));
    const folders = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "rootfolder")))
      .body as Record<string, unknown>[];
    // The same root folder at another path: an unobserved state.
    lidarr.replaceConfiguration(
      "rootfolder",
      folders.map((folder) => ({ ...folder, path: "/media/example/moved" })),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).not.toBeUndefined();
    expect(sent("POST", "artist")).toEqual([]);
  });
});

describe("adding an album under an artist the library holds", () => {
  /** A recorded album candidate whose recorded artist the recorded library holds. */
  const heldArtistAlbum = "00000000-0000-4000-8000-000000000014";
  const heldArtistId = "00000000-0000-4000-8000-000000000016";

  it("sends the held artist exactly as read, without add options", async () => {
    const result = await change(await addArgs(heldArtistAlbum, "album"));

    expect(result.status).toBe("ok");
    const nested = bodyOf(sent("POST", "album")[0]).artist;
    expect(nested).toEqual(heldBy(heldArtistId));
    expect(nested).not.toHaveProperty("addOptions");
    expect(sent("POST", "artist")).toEqual([]);
  });

  it("guards and sends the artist's own record, read by its id, not the record found by its MusicBrainz id", async () => {
    const held = heldBy(heldArtistId);
    const args = await addArgs(heldArtistAlbum, "album");
    // `artist/{id}` answering differently from `artist?mbId=`: first with add
    // options pending, then settled and carrying a field the other lacks. An
    // unobserved state built from the recorded record.
    const own = { ...held, cleanName: "own-record" };
    lidarr.fail({
      method: "GET",
      route: `artist/${String(held.id)}`,
      status: 200,
      body: { ...own, addOptions: { monitor: "all", albumsToMonitor: [], monitored: true } },
      times: 1,
    });
    const before = lidarr.requests.length;
    const refused = await change(args);
    expect(outcome(refused).error?.message).toContain("still applying");
    expect(writesSince(before)).toEqual([]);

    lidarr.fail({
      method: "GET",
      route: `artist/${String(held.id)}`,
      status: 200,
      body: own,
      times: 1,
    });
    const added = await change(args);
    expect(added.status).toBe("ok");
    expect(bodyOf(sent("POST", "album")[0]).artist).toEqual(own);
  });

  it("discloses and fingerprints the held artist's own name, so renaming it makes the plan stale", async () => {
    const held = heldBy(heldArtistId);
    const lookupName = "Example Lookup Name";
    // The album lookup naming the held artist differently from its own
    // record, and answering the same once the record is renamed: an
    // unobserved state built from the recorded records.
    const recorded = (await recordedAlbumCandidates()).find(
      (record) => record.foreignAlbumId === heldArtistAlbum,
    );
    const answered = [
      { ...recorded, artistId: held.id, artist: { ...held, artistName: lookupName } },
    ];
    const args = await addArgs(heldArtistAlbum, "album", { mode: "plan" });
    lidarr.fail({ method: "GET", route: "album/lookup", status: 200, body: answered });

    const planned = await change(args);
    expect(planned.status).toBe("ok");
    expect(disclosure(planned)).toContain(`“${String(held.artistName)}” is already in the library`);
    expect(disclosure(planned)).not.toContain(lookupName);

    held.artistName = "Example Renamed Artist";
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(errorCode(applied)).toBe("stale_plan");
    expect(sent("POST", "album")).toEqual([]);
  });

  it("refuses an album the artist holds under another spelling of its id", async () => {
    // The recorded album held under a padded id, which a lookup of its id
    // does not mark held, and a candidate for it nesting its held artist: an
    // unobserved state.
    const id = String(lidarr.albums().find((record) => record.id === albumOne)?.foreignAlbumId);
    lidarr.patchAlbum(albumOne, { foreignAlbumId: `  ${id} ` });
    await editAlbumCandidate(newAlbum, (record) => ({
      ...record,
      foreignAlbumId: id,
      artist: { ...heldArtist() },
    }));

    const result = await change(await addArgs(id, "album"));

    expect(errorCode(result)).toBe("conflict");
    expect(outcome(result).error?.remediation).toContain("set_monitoring");
    // Found by comparing the artist's own albums, after the reads by id found none.
    expect(sent("GET", "album").some((request) => request.query.artistId === recordedArtist)).toBe(
      true,
    );
    expect(sent("POST", "album")).toEqual([]);
  });

  it("refuses an add it cannot prove new because an album of the artist names no MusicBrainz id", async () => {
    // A held album whose id is missing or blank: unobserved states.
    await editAlbumCandidate(newAlbum, (record) => ({ ...record, artist: { ...heldArtist() } }));
    const args = await addArgs(newAlbum, "album");
    const before = lidarr.requests.length;
    for (const foreignAlbumId of [undefined, "  "]) {
      lidarr.patchAlbum(albumTwo, { foreignAlbumId });
      expect(errorCode(await change(args)), String(foreignAlbumId)).toBe("unexpected_response");
    }
    expect(writesSince(before)).toEqual([]);
  });

  it.each([
    ["foreignAlbumId", "the album itself"],
    ["artistId", "the artist's albums"],
  ])("adds nothing where the library's answer by %s, for %s, cannot be read", async (filter) => {
    const candidate = (await recordedAlbumCandidates()).find(
      (record) => record.foreignAlbumId === heldArtistAlbum,
    );
    const args = await addArgs(heldArtistAlbum, "album");
    // Any row naming the album shows it is not new, whatever else it says.
    const answers: readonly (readonly [number, unknown])[] = [
      ...[undefined, null, 0, -1, "7", 1.5].map((id) => [200, [{ ...candidate, id }]] as const),
      ...[undefined, null, " ", 5].map(
        (id) => [200, [{ ...candidate, id: 7, foreignAlbumId: id }]] as const,
      ),
      [200, [null]],
      [200, null],
      [200, { records: [] }],
      [500, {}],
    ];
    for (const [status, body] of answers) {
      let answered = false;
      lidarr.onRequest(({ route, query }) => {
        if (route !== "album" || query[filter] === undefined || answered) return;
        answered = true;
        lidarr.fail({ method: "GET", route, status, body, times: 1 });
      });
      const code = errorCode(await change(args));
      expect(answered).toBe(true);
      expect(["unexpected_response", "conflict"], JSON.stringify(body)).toContain(code);
    }
    expect(writesSince(0)).toEqual([]);
  });

  it("neither reads nor needs a configuration it does not use", async () => {
    const before = lidarr.requests.length;
    const planned = await change(await addArgs(heldArtistAlbum, "album", { mode: "plan" }));
    expect(planned.status).toBe("ok");
    expect(
      lidarr.requests
        .slice(before)
        .filter((request) =>
          ["rootfolder", "qualityprofile", "metadataprofile", "tag"].includes(request.route),
        ),
    ).toEqual([]);
    expect(planned.mutation?.readSet?.map((entry) => entry.key)).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^(rootFolder|qualityProfile|metadataProfile):/u),
      ]),
    );

    // Every quality profile deleted since: the add never used one.
    lidarr.replaceConfiguration("qualityprofile", []);
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
  });

  it("refuses, sending nothing, when the held record names no artist id or another one", async () => {
    const args = await addArgs(heldArtistAlbum, "album");
    const held = heldBy(heldArtistId);
    const cases: readonly {
      readonly label: string;
      readonly record: unknown;
      readonly status?: number;
      readonly code?: string;
    }[] = [
      { label: "missing", record: (({ foreignArtistId: _id, ...rest }) => rest)(held) },
      { label: "blank", record: { ...held, foreignArtistId: "  " } },
      { label: "another artist", record: { ...held, foreignArtistId: newAlbumArtist } },
      { label: "different local id", record: { ...held, id: 9999 } },
      ...[undefined, null, 0, -1, "7", 1.5].map((id) => ({
        label: `id ${JSON.stringify(id)}`,
        record: { ...held, id },
        code: typeof id === "number" && id < 1 ? "conflict" : "unexpected_response",
      })),
      { label: "null artist id", record: { ...held, foreignArtistId: null } },
      { label: "no record", record: null, code: "unexpected_response" },
      { label: "failed read", record: {}, status: 500, code: "unexpected_response" },
    ];
    for (const { label, record, status = 200, code = "conflict" } of cases) {
      const before = lidarr.requests.length;
      // The artist's own record, merged from another id or with its id taken
      // off: an unobserved state.
      lidarr.fail({
        method: "GET",
        route: `artist/${String(held.id)}`,
        status,
        body: record,
        times: 1,
      });

      const result = await change(args);

      expect(errorCode(result), label).toBe(code);
      expect(writesSince(before), label).toEqual([]);
    }
    // The same id padded is the same artist.
    lidarr.fail({
      method: "GET",
      route: `artist/${String(held.id)}`,
      status: 200,
      body: { ...held, foreignArtistId: ` ${heldArtistId} ` },
      times: 1,
    });
    expect((await change({ ...args, mode: "plan" })).status).toBe("ok");
  });
});

describe("adding an artist the library already holds", () => {
  it("names the edit, which is refused until the initial add has finished", async () => {
    const id = String(heldArtist().foreignArtistId);
    await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...heldArtist() } }));
    const args = await addArgs(id, "artist");
    lidarr.rearm(Number(recordedArtist));
    const before = lidarr.requests.length;

    const refused = await change(args);

    expect(outcome(refused).error).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("already in this library"),
      recoverable: true,
      remediation:
        "Read the record from arr_library_query. Once the application has finished adding it, call arr_library_change with intent edit_media on its reference.",
    });
    const edit = {
      intent: "edit_media",
      mode: "apply",
      items: [(await artistRecord()).reference],
      changes: { monitorNewItems: "new" },
    };
    expect(heldArtist().monitorNewItems).not.toBe("new");
    const pending = await change(edit);
    expect(errorCode(pending)).toBe("conflict");
    expect(outcome(pending).error?.message).toContain("still applying");
    expect(writesSince(before)).toEqual([]);

    lidarr.settle(Number(recordedArtist));
    expect((await change(edit)).mutation?.receipt?.state).toBe("succeeded");
    expect(heldArtist().monitorNewItems).toBe("new");
  });
});

describe("a plan whose recorded reference expired", () => {
  const searchTool = findToolDefinition("arr_search_start") as ToolDefinition;
  const activityTool = findToolDefinition("arr_activity_query") as ToolDefinition;
  const search = (args: Record<string, unknown>) =>
    call(searchTool, { target: "lidarr_artist", ...args });

  it.each(["not sent", "refused", "lost"] as const)(
    "starts one search by following its hint where an earlier call was %s",
    async (earlier) => {
      const clock = createManualClock();
      context = createTestToolContext({
        environment: lidarrInstanceEnvironment(lidarr),
        state: createWorkflowState({ clock }),
      });
      lidarr.replaceCommands([]);
      const artist = (await artistRecord()).reference;
      clock.advance(referenceLifetimes.media - referenceLifetimes.plan + 1);
      const plan = (await search({ mode: "plan", artist })).mutation?.plan;
      if (earlier === "refused") {
        lidarr.fail({ method: "POST", route: "command", status: 429, body: {}, times: 1 });
        const refused = await search({ mode: "apply", artist });
        expect(errorCode(refused)).toBe("rate_limit");
        expect(refused.mutation?.receipt?.state).toBe("failed");
      }
      if (earlier === "lost") {
        lidarr.loseWriteAnswers(true);
        const lost = await search({ mode: "apply", artist });
        expect(errorCode(lost)).toBe("unavailable_application");
        expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
        expect(outcome(lost).error?.remediation).toContain(
          "Check arr_activity_query, view commands",
        );
        lidarr.loseWriteAnswers(false);
      }
      clock.advance(referenceLifetimes.plan - 1);

      const expired = await call(searchTool, { mode: "apply", plan });

      expect(expired.errors).toMatchObject([
        {
          code: "stale_reference",
          recoverable: true,
          remediation:
            "If no earlier call made this change, because it was never sent or was refused, repeat all the queries that produced the plan's references, then make and apply a new plan with the fresh ones. Where the outcome of an earlier call is unknown, do the checks its result names first.",
        },
      ]);
      expect(sent("POST", "command")).toHaveLength(earlier === "not sent" ? 0 : 1);
      const activity = await call(activityTool, { view: "commands", applications: ["lidarr"] });
      const { items } = outcome(activity).data as { items: { name: string }[] };
      const started = items.some(({ name }) => name === "ArtistSearch");
      expect(started).toBe(earlier === "lost");
      if (!started) {
        const fresh = (await artistRecord()).reference;
        const renewed = (await search({ mode: "plan", artist: fresh })).mutation?.plan;
        const applied = await call(searchTool, { mode: "apply", plan: renewed });
        expect(applied.mutation?.receipt?.state).toBe("succeeded");
      }
      const accepted = lidarr.writes.filter(({ route }) => route === "command");
      expect(accepted.map(({ body }) => body)).toEqual([
        { name: "ArtistSearch", artistId: Number(recordedArtist) },
      ]);
    },
  );
});

describe("adding a second album under an artist an earlier album add created", () => {
  it("refuses while the artist's add options are pending, whatever its refresh is doing", async () => {
    await twoAlbumsOfOneNewArtist();
    expect((await change(await addArgs(newAlbum, "album"))).status).toBe("ok");
    const artist = heldBy(newAlbumArtist);
    expect(artist.addOptions).toBeDefined();

    // The refresh command the add queued, in each state Lidarr reports one in:
    // none of them is what the guard reads, so none of them lets the add past.
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "command")))
      .body as Record<string, unknown>[];
    for (const status of ["queued", "started", "failed"]) {
      lidarr.replaceCommands([
        { ...recorded[0], name: "RefreshArtist", status, body: { artistId: artist.id } },
      ]);
      const before = lidarr.requests.length;
      const refused = await change(await addArgs(otherNewAlbum, "album"));

      expect(errorCode(refused), status).toBe("conflict");
      expect(outcome(refused).error?.message, status).toContain("still applying");
      expect(outcome(refused).error?.remediation, status).toContain("retry");
      expect(writesSince(before), status).toEqual([]);
    }

    // Settled, the same add proceeds — with a refresh still running beside it.
    lidarr.replaceCommands([
      { ...recorded[0], name: "RefreshArtist", status: "started", body: { artistId: artist.id } },
    ]);
    lidarr.settle(Number(artist.id));
    expect((await change(await addArgs(otherNewAlbum, "album"))).status).toBe("ok");
  });

  it("sends the existing artist exactly as read, adds only the second album, and changes nothing about the artist", async () => {
    await twoAlbumsOfOneNewArtist();
    expect((await change(await addArgs(newAlbum, "album"))).status).toBe("ok");
    lidarr.settle(Number(heldBy(newAlbumArtist).id));
    const before = structuredClone(heldBy(newAlbumArtist));
    const first = structuredClone(
      lidarr.albums().find((album) => album.foreignAlbumId === newAlbum),
    );

    const planned = await change(
      await addArgs(otherNewAlbum, "album", { mode: "plan", monitorNewItems: "all" }),
    );
    expect(disclosure(planned)).toMatch(
      /already in the library: “[^”]+” is added under it unchanged, and this add's root folder, profiles, tags, and new-album monitoring are not applied/u,
    );
    expect(disclosure(planned)).not.toContain("add its artist");
    expect(disclosure(planned)).toContain("remove any import-list exclusion");

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");

    const posted = sent("POST", "album");
    expect(posted).toHaveLength(2);
    const second = bodyOf(posted[1]);
    expect(second.foreignAlbumId).toBe(otherNewAlbum);
    expect(second.monitored).toBe(true);
    expect(second.artist).toEqual(before);
    expect(second.artist).not.toHaveProperty("addOptions");
    expect(sent("POST", "artist")).toEqual([]);
    expect(artistsBy(newAlbumArtist)).toEqual([before]);
    // The first album is untouched by the second add.
    expect(lidarr.albums().find((album) => album.foreignAlbumId === newAlbum)).toEqual(first);
  });

  it("refuses at apply a plan made while the artist was settled once its options are re-armed", async () => {
    await twoAlbumsOfOneNewArtist();
    expect((await change(await addArgs(newAlbum, "album"))).status).toBe("ok");
    const artistId = Number(heldBy(newAlbumArtist).id);
    lidarr.settle(artistId);
    const planned = await change(await addArgs(otherNewAlbum, "album", { mode: "plan" }));
    expect(planned.status).toBe("ok");
    expect(planned.mutation?.readSet?.map((entry) => entry.key)).toContain(
      `artist:${newAlbumArtist}`,
    );

    // The pending state is unobserved: a created artist with add options put back.
    lidarr.rearm(artistId);
    const before = lidarr.requests.length;
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("conflict");
    expect(writesSince(before)).toEqual([]);
  });
});

describe("artist folder reuse by a different artist", () => {
  async function deletion() {
    return {
      intent: "delete_media",
      mode: "apply",
      items: [(await artistRecord()).reference],
      deleteFiles: true,
      addImportListExclusion: false,
    };
  }

  it.each([
    ["before monitoring", "artist/17", 1],
    ["monitoring", "album/monitor", 1],
    ["artist reread", "artist/17", 2],
    ["search", "command", 2],
    ["sibling album", "command", 2],
  ] as const)(
    "protects a monitored album that can move across disjoint artist folders (%s)",
    async (stage, pauseAt, artistReads) => {
      const id = String(lidarr.albums().find((album) => album.id === albumOne)?.foreignAlbumId);
      const second = lidarr.artists().find((artist) => artist.id === 18);
      if (!second) throw new Error("Expected another artist");
      second.path = "/music/second";
      heldArtist().path = "/music/first";
      lidarr.patchAlbum(albumOne, { monitored: false });
      const target = await artistRecord("18");
      const sibling = stage === "sibling album";
      if (sibling) lidarr.patchAlbum(albumTwo, { artistId: 18 });
      const remove = {
        ...(await deletion()),
        items: [
          sibling ? (await albumRecord(albumTwo, target.reference)).reference : target.reference,
        ],
      };
      let removed: ToolResult<unknown> | undefined;
      let reads = 0;
      lidarr.onRequest(async ({ route }) => {
        if (route === "artist/17") reads++;
        if (route !== pauseAt || reads !== artistReads) return;
        lidarr.onRequest(undefined);
        // The album can move after the last album read while the add is
        // waiting for its original artist or the search command's reply.
        if (reads === 2) lidarr.patchAlbum(albumOne, { artistId: 18 });
        removed = await change(remove);
      });
      const added = await addTitle(mediaContext(), { kind: "album", id });
      if (stage === "before monitoring") {
        expect(removed?.status).toBe("ok");
        expect(added.errors).toMatchObject([{ code: "conflict" }]);
        expect(sent("PUT", "album/monitor")).toEqual([]);
        expect(sent("POST", "command")).toEqual([]);
        return;
      }
      expect(added.outcome).toBe("added");
      expect(sent("POST", "command")).toHaveLength(1);
      if (sibling) {
        expect(removed?.status).toBe("ok");
        expect(sent("DELETE", "album/64")).toHaveLength(1);
      } else {
        expect(removed?.applications[0]?.items).toMatchObject([{ error: { code: "conflict" } }]);
        expect(sent("DELETE", /./u)).toEqual([]);
      }
    },
  );

  function nextClaim() {
    const { titleLocks } = context.state;
    const run = titleLocks.run;
    return new Promise<void>((resolve) => {
      titleLocks.run = (key, action) => {
        titleLocks.run = run;
        resolve();
        return run(key, action);
      };
    });
  }

  for (const toolset of ["arr", "media"] as const) {
    async function albumAdd() {
      const args = await addArgs(newAlbum, "album");
      return async () => {
        if (toolset === "arr") {
          const result = await change(args);
          return result.status === "ok" ? "added" : errorCode(result);
        }
        const result = await addTitle(mediaContext(), { kind: "album", id: newAlbum });
        return result.outcome ?? result.errors[0]?.code;
      };
    }

    it.each([true, false])(
      `rechecks the artist after a queued ${toolset} album add before media removal (files %s)`,
      async (deleteFiles) => {
        const id = String(heldArtist().foreignArtistId);
        await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...heldArtist() } }));
        const add = await albumAdd();
        let removing: ReturnType<typeof removeArtist> | undefined;
        lidarr.onRequest(({ method, route }) => {
          if (method !== "POST" || route !== "album") return;
          lidarr.onRequest(undefined);
          const queued = nextClaim();
          removing = removeArtist(mediaContext(), id, deleteFiles);
          return queued;
        });
        expect(await add()).toBe("added");
        const result = await removing;
        if (deleteFiles) {
          expect(result?.errors).toMatchObject([{ code: "conflict" }]);
          expect(sent("DELETE", /./u)).toEqual([]);
          expect((await removeArtist(mediaContext(), id, deleteFiles)).outcome).toBe("removed");
        } else {
          expect(result?.outcome).toBe("removed");
        }
        expect(lidarr.writes.map((w) => w.method)).toEqual(["POST", "DELETE"]);
      },
    );

    it.each(["accepted", "refused", "unknown", "disjoint"] as const)(
      `checks the ${toolset} destination when media removal finishes during lookup (%s)`,
      async (reply) => {
        const id = String(heldArtist().foreignArtistId);
        const add = await albumAdd();
        heldArtist().path = "/music/private";
        await editAlbumCandidate(newAlbum, (row) => ({
          ...row,
          artist: {
            ...(row.artist as object),
            path: reply === "disjoint" ? "/music/private2" : "/music/private/subfolder",
          },
        }));
        if (reply === "refused" || reply === "unknown") {
          lidarr.fail({
            method: "DELETE",
            route: "artist/17",
            status: reply === "refused" ? 400 : 500,
            body: {},
          });
        }
        let removed: Awaited<ReturnType<typeof removeArtist>> | undefined;
        lidarr.onRequest(async ({ route }) => {
          if (route !== "album/lookup") return;
          lidarr.onRequest(undefined);
          removed = await removeArtist(mediaContext(), id, true);
        });
        const blocked = reply === "accepted" || reply === "unknown";
        expect(await add()).toBe(blocked ? "conflict" : "added");
        expect(removed?.warnings).toHaveLength(reply === "refused" ? 0 : 1);
        expect(sent("POST", "album")).toHaveLength(blocked ? 0 : 1);
        expect(sent("DELETE", "artist/17")).toHaveLength(1);
      },
    );
  }

  it.each(["artist reread", "search", "claim retry"])(
    "protects the local album when its artist and metadata id both change during %s",
    async (stage) => {
      const remove = { ...(await deletion()), items: [(await albumRecord(albumOne)).reference] };
      const id = String(lidarr.albums().find((album) => album.id === albumOne)?.foreignAlbumId);
      lidarr.patchAlbum(albumOne, { monitored: false });
      let removed: ReturnType<typeof change> | undefined;
      let reads = 0;
      lidarr.onRequest(async ({ route }) => {
        if (route === "artist/17") reads++;
        if (stage === "artist reread" ? route !== "artist/17" || reads !== 2 : route !== "command")
          return;
        lidarr.onRequest(undefined);
        const move = () => lidarr.patchAlbum(albumOne, { artistId: 18, foreignAlbumId: newAlbum });
        if (stage === "claim retry") {
          // The deletion queues on the original artist, then must take the
          // new artist's claim after the search has already answered.
          const queued = nextClaim();
          removed = change(remove);
          await queued;
          move();
        } else {
          move();
          removed = change(remove);
          await removed;
        }
      });
      const added = await addTitle(mediaContext(), { kind: "album", id });
      const result = await removed;
      expect(added.outcome).toBe("added");
      expect(sent("POST", "command")).toHaveLength(1);
      expect(sent("GET", "album/63")).toHaveLength(stage === "claim retry" ? 3 : 2);
      expect(result?.applications[0]?.items).toMatchObject([{ error: { code: "conflict" } }]);
      expect(sent("DELETE", /./u)).toEqual([]);
      expect((await change(remove)).status).toBe("ok");
    },
  );

  it("blocks a queued deletion of the original artist if the album moves during the search", async () => {
    const remove = await deletion();
    const id = String(lidarr.albums().find((album) => album.id === albumOne)?.foreignAlbumId);
    const second = lidarr.artists().find((artist) => artist.id === 18);
    if (!second) throw new Error("Expected another artist");
    second.path = heldArtist().path;
    lidarr.patchAlbum(albumOne, { monitored: false });
    let removed: ReturnType<typeof change> | undefined;
    lidarr.onRequest(({ route }) => {
      if (route !== "command") return;
      lidarr.onRequest(undefined);
      lidarr.patchAlbum(albumOne, { artistId: 18 });
      const queued = nextClaim();
      removed = change(remove);
      return queued;
    });
    const added = await addTitle(mediaContext(), { kind: "album", id });
    const result = await removed;
    expect(added.outcome).toBe("added");
    expect(result?.applications[0]?.items).toMatchObject([{ error: { code: "conflict" } }]);
    expect(sent("DELETE", /./u)).toEqual([]);
    expect((await change(remove)).status).toBe("ok");
  });

  it.each(["duplicate", "moved", "same", "retry", "retry after lost write"])(
    "checks the local artist of a monitored album when the normalized artist id is unchanged (%s)",
    async (scenario) => {
      const remove = await deletion();
      const second = lidarr.artists().find((artist) => artist.id === 18);
      if (!second) throw new Error("Expected another artist");
      second.foreignArtistId = heldArtist().foreignArtistId;
      heldArtist().foreignArtistId = ` ${String(second.foreignArtistId)} `;
      second.path = heldArtist().path;
      const id = String(lidarr.albums().find((album) => album.id === albumOne)?.foreignAlbumId);
      lidarr.patchAlbum(albumOne, {
        artistId: scenario === "duplicate" ? 18 : 17,
        monitored: false,
      });
      let added: Awaited<ReturnType<typeof addTitle>> | undefined;
      lidarr.onRequest(async ({ route }) => {
        if (route !== "artist/17") return;
        lidarr.onRequest(({ method }) => {
          if (scenario.startsWith("retry") && method === "PUT") {
            lidarr.loseWriteAnswers(scenario === "retry after lost write");
            lidarr.fail({ method: "GET", route: "album", status: 503, body: {}, times: 1 });
          }
          if (method === "POST") lidarr.loseWriteAnswers(false);
          if (scenario === "moved" && method === "PUT")
            lidarr.patchAlbum(albumOne, { artistId: 18 });
        });
        added = await addTitle(mediaContext(), { kind: "album", id });
      });
      const result = await change(remove);
      if (scenario === "moved") {
        expect(added?.errors).toMatchObject([{ code: "conflict" }]);
        expect(added?.warnings).toEqual([expect.stringMatching(/no search was started/u)]);
        expect(sent("POST", "command")).toEqual([]);
      } else {
        expect(added?.outcome).toBe("added");
        expect(sent("POST", "command")).toHaveLength(1);
      }
      expect(sent("PUT", "album/monitor")).toHaveLength(1);
      expect(outcome(result).items).toMatchObject([{ error: { code: "conflict" } }]);
      expect(sent("DELETE", /./u)).toEqual([]);
    },
  );

  it.each([
    ["another album", "conflict"],
    ["another album after a lost reply", "conflict"],
    ["another artist", "conflict"],
    ["another artist after a lost reply", "conflict"],
    ["another artist, unmonitored", "conflict"],
    ["another artist, unmonitored after a lost reply", "conflict"],
    ["changed artist identity", "conflict"],
    ["changed folder", "conflict"],
    ["missing folder", "unexpected_response"],
    ["pending artist", "conflict"],
    ["missing album", "conflict"],
    ["malformed album", "unexpected_response"],
    ["missing parent identity", "unexpected_response"],
    ["malformed artist", "unexpected_response"],
    ["unreadable album", "unavailable_application"],
    ["unreadable artist", "unavailable_application"],
  ] as const)(
    "skips the search and retains the monitoring reservation after a change (%s)",
    async (changeAfterPut, code) => {
      const unmonitored = changeAfterPut.includes("unmonitored");
      // Another record under the same id does not show what became of the first.
      const unknown = unmonitored || changeAfterPut === "another album after a lost reply";
      const remove = await deletion();
      const id = String(lidarr.albums().find((row) => row.id === albumOne)?.foreignAlbumId);
      const old = heldArtist();
      old.path = "/music/before";
      lidarr.patchAlbum(albumOne, {
        monitored: false,
        releaseDate: "2020-01-01T00:00:00Z",
        statistics: { trackCount: 1, trackFileCount: 0 },
      });
      let changed: typeof old = {};
      let added: Awaited<ReturnType<typeof addTitle>> | undefined;
      lidarr.onRequest(async ({ route }) => {
        if (route !== "artist/17") return;
        lidarr.onRequest(({ method }) => {
          if (method !== "PUT") return;
          if (changeAfterPut.endsWith("lost reply")) lidarr.loseWriteAnswers(true);
          lidarr.onRequest(() => {
            lidarr.onRequest(undefined);
            if (changeAfterPut.startsWith("another album"))
              lidarr.patchAlbum(albumOne, { id: 500 });
            if (changeAfterPut.startsWith("another artist")) {
              const next = lidarr.artists().find((artist) => artist.id === 18);
              if (!next) throw new Error("Expected another artist");
              next.path = "/music/elsewhere";
              lidarr.patchAlbum(albumOne, { artistId: 18, monitored: !unmonitored });
            }
            if (changeAfterPut === "changed artist identity") old.foreignArtistId = newArtist;
            if (changeAfterPut === "missing parent identity") delete old.foreignArtistId;
            if (changeAfterPut === "malformed artist") {
              lidarr.fail({
                method: "GET",
                route: "artist/17",
                status: 200,
                body: { ...old, foreignArtistId: null },
                times: 1,
              });
            }
            if (changeAfterPut === "changed folder") old.path = "/music/elsewhere";
            if (changeAfterPut === "missing folder") delete old.path;
            if (changeAfterPut === "pending artist") lidarr.rearm(17);
            if (changeAfterPut === "missing album")
              lidarr.patchAlbum(albumOne, { foreignAlbumId: newAlbum });
            if (changeAfterPut === "malformed album") {
              lidarr.fail({
                method: "GET",
                route: "album",
                status: 200,
                body: [{ id: albumOne }],
                times: 1,
              });
            }
            if (changeAfterPut.startsWith("unreadable")) {
              const route =
                changeAfterPut === "unreadable artist" ? "artist/17" : /^album(?:\/63)?$/u;
              lidarr.fail({
                method: "GET",
                route,
                status: 503,
                body: {},
                times: route === "artist/17" ? 1 : 2,
              });
            }
          });
        });
        const artist = { ...old };
        added = await addTitle(mediaContext(), { kind: "album", id });
        lidarr.loseWriteAnswers(false);
        if (changeAfterPut.startsWith("another album")) {
          // The monitored album the read after the request was answered with.
          const sentAt = lidarr.requests.findIndex(({ method }) => method === "PUT");
          expect(lidarr.requests.slice(sentAt + 1)).toMatchObject([
            { method: "GET", route: "album", query: { foreignAlbumId: id } },
          ]);
          expect(lidarr.albums().find((row) => row.foreignAlbumId === id)).toMatchObject({
            id: 500,
            monitored: true,
          });
        }
        changed = { ...old };
        Object.assign(old, artist);
        lidarr.settle(17);
      });
      const result = await change(remove);
      expect(sent("PUT", "album/monitor")).toHaveLength(1);
      expect(sent("POST", "command")).toEqual([]);
      expect(added?.outcome).toBeUndefined();
      const checkStatus =
        "check media_status: if the album is not in the library, add it again; if it counts as missing, use media_search_again; if it does not count as missing although files are missing, ask this server's operator to check why.";
      const [recoverable, remediation] = unknown
        ? [
            false,
            "The album may still become monitored, and no search was started. Ask this server's operator to check the album.",
          ]
        : code === "unexpected_response"
          ? [
              false,
              `Ask this server's operator to check the version of the source of albums. Then ${checkStatus}`,
            ]
          : changeAfterPut === "pending artist"
            ? [
                true,
                `No search was started. Wait until the application has finished setting up the artist, then ${checkStatus}`,
              ]
            : code === "unavailable_application"
              ? [true, `No search was started. Wait, then ${checkStatus}`]
              : [
                  true,
                  `The album or its artist changed, and no search was started, so ${checkStatus}`,
                ];
      const message = {
        conflict: "the source of albums reported a conflicting change",
        unavailable_application: "the source of albums is unavailable",
        unexpected_response: "the source of albums answered in a way this server cannot use",
      }[code];
      expect(added?.errors).toEqual([{ code, message, recoverable, remediation }]);
      expect(added?.warnings).toEqual(["Monitoring may have changed, but no search was started."]);
      expect(JSON.stringify(added)).not.toContain("/music/");
      expect(outcome(result).items).toMatchObject([{ error: { code: "conflict" } }]);
      expect(sent("DELETE", /./u)).toEqual([]);
      if (unknown || code === "unexpected_response" || changeAfterPut === "pending artist") return;

      // Follow the advice where the change is still in place.
      Object.assign(old, changed);
      lidarr.answerRead("queue/details", () => []);
      const { in_library, missing } = await readStatus(mediaContext(), { kind: "album", id });
      const searched = () => sent("POST", "command").map(({ body }) => body);
      if (changeAfterPut === "missing album") {
        expect(in_library).toBe(false);
        expect((await addTitle(mediaContext(), { kind: "album", id })).outcome).toBe("added");
        expect(sent("POST", "album")).toMatchObject([{ body: { foreignAlbumId: id } }]);
        expect(searched()).toEqual([]);
      } else {
        expect({ in_library, missing }).toEqual({ in_library: true, missing: 1 });
        expect((await searchAgain(mediaContext(), { kind: "album", id })).searched).toBe(1);
        const intended = lidarr.albums().find((row) => row.foreignAlbumId === id)?.id;
        expect(searched()).toMatchObject([{ albumIds: [intended] }]);
      }
    },
  );

  for (const toolset of ["arr", "media"] as const) {
    it.each(["same", "different"])(
      `compares the local artist id before the ${toolset} add under a renamed artist (%s id)`,
      async (match) => {
        const artist = heldArtist();
        artist.path = "/music/current";
        await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...artist } }));
        const args = await addArgs(newAlbum, "album");
        await withTitleWrite(context.state.titleLocks, async (remove) => {
          remove.beginDeletionRead();
          expect(
            remove.reserveDeletion({
              artistKey: titleLockKey("artist", newArtist),
              artistId: match === "same" ? 17 : 18,
              folder: "/music/old",
            }),
          ).toBe(true);
          const error =
            toolset === "arr"
              ? outcome(await change(args)).error
              : (await addTitle(mediaContext(), { kind: "album", id: newAlbum })).errors[0];
          expect(error?.code).toBe(match === "same" ? "conflict" : undefined);
          expect(sent("POST", "album")).toHaveLength(match === "same" ? 0 : 1);
        });
      },
    );

    it.each([otherNewAlbum, undefined])(
      `keeps an unknown local album id when the ${toolset} create reply does not identify the album (%s)`,
      async (foreignAlbumId) => {
        await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...heldArtist() } }));
        const args = await addArgs(newAlbum, "album");
        lidarr.fail({
          method: "POST",
          route: "album",
          status: 201,
          body: { id: 201, foreignAlbumId, artistId: 17 },
        });
        await withTitleWrite(context.state.titleLocks, async (remove) => {
          if (toolset === "arr") await change(args);
          else await addTitle(mediaContext(), { kind: "album", id: newAlbum });
          expect(sent("POST", "album")).toHaveLength(1);
          remove.beginDeletionRead();
          expect(
            remove.reserveDeletion({
              artistKey: titleLockKey("artist", newArtist),
              artistId: 18,
              albumKey: titleLockKey("album", otherNewAlbum),
              albumId: albumTwo,
              folder: "/another",
              filePaths: ["/another/track"],
            }),
          ).toBe(false);
        });
      },
    );

    it(`retains the local album id from the ${toolset} create reply if both metadata ids change`, async () => {
      await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...heldArtist() } }));
      const args = await addArgs(newAlbum, "album");
      await withTitleWrite(context.state.titleLocks, async (remove) => {
        if (toolset === "arr") expect((await change(args)).status).toBe("ok");
        else
          expect((await addTitle(mediaContext(), { kind: "album", id: newAlbum })).outcome).toBe(
            "added",
          );
        const created = lidarr.albums().find((row) => row.foreignAlbumId === newAlbum);
        if (!created) throw new Error("Expected a created album");
        remove.beginDeletionRead();
        const reassigned = {
          artistKey: titleLockKey("artist", newArtist),
          artistId: 18,
          albumKey: titleLockKey("album", otherNewAlbum),
          albumId: Number(created.id),
          folder: "/another",
          filePaths: ["/another/track"],
        };
        expect(remove.reserveDeletion(reassigned)).toBe(false);
        expect(remove.reserveDeletion({ ...reassigned, albumId: albumTwo })).toBe(true);
      });
    });

    it.each([
      "artist",
      "new parent",
      "existing parent",
      "same parent",
      "missing id",
      "conflicting id",
      "wrong album",
    ] as const)(
      `checks the confirmed local artist for the ${toolset} add before deleting a normalized match (%s)`,
      async (scenario) => {
        const remove = await deletion();
        const kind = scenario === "artist" ? "artist" : "album";
        const id = kind === "artist" ? newArtist : newAlbum;
        const args = await addArgs(id, kind);
        const old = heldArtist();
        const duplicate = ["artist", "new parent", "existing parent"].includes(scenario);
        old.foreignArtistId = duplicate
          ? ` ${kind === "artist" ? newArtist : newAlbumArtist} `
          : newAlbumArtist;
        old.path = "/media/example/example-1/example-2/private";
        if (scenario === "existing parent") {
          const second = lidarr.artists().find((artist) => artist.id === 18);
          if (!second) throw new Error("Expected another artist");
          second.foreignArtistId = newAlbumArtist;
          second.path = old.path;
        }
        if (
          scenario === "missing id" ||
          scenario === "conflicting id" ||
          scenario === "wrong album"
        ) {
          lidarr.fail({
            method: "POST",
            route: "album",
            status: 201,
            body: {
              id: 201,
              foreignAlbumId: scenario === "wrong album" ? otherNewAlbum : newAlbum,
              artistId: scenario === "missing id" ? undefined : 17,
              artist:
                scenario === "missing id"
                  ? undefined
                  : { ...old, id: scenario === "conflicting id" ? 18 : 17 },
            },
          });
        }
        let added = false;
        lidarr.onRequest(async ({ route }) => {
          if (route !== "artist/17") return;
          lidarr.onRequest(undefined);
          added =
            toolset === "arr"
              ? (await change(args)).status === "ok"
              : (
                  await addTitle(
                    mediaContext(),
                    kind === "artist" ? { kind, id, albums: "all" } : { kind, id },
                  )
                ).outcome === "added";
        });
        const result = await change(remove);
        expect(added).toBe(true);
        expect(sent("POST", kind)).toHaveLength(1);
        // Even the original artist can retain the tracks of an album that moved.
        expect(outcome(result).items).toMatchObject([{ error: { code: "conflict" } }]);
        expect(sent("DELETE", /./u)).toEqual([]);
      },
    );

    it.each(["artist", "album"] as const)(
      `accounts for only a direct artist add on a fresh read after a ${toolset} %s add`,
      async (kind) => {
        const remove = { ...(await deletion()), items: [(await albumRecord(albumOne)).reference] };
        const id = kind === "artist" ? newArtist : newAlbum;
        const args = await addArgs(id, kind);
        let added = false;
        lidarr.onRequest(async ({ route }) => {
          if (route !== `album/${albumOne}`) return;
          lidarr.onRequest(undefined);
          added =
            toolset === "arr"
              ? (await change(args)).status === "ok"
              : (
                  await addTitle(
                    mediaContext(),
                    kind === "artist" ? { kind, id, albums: "all" } : { kind, id },
                  )
                ).outcome === "added";
          const artistId = Number(heldBy(kind === "artist" ? newArtist : newAlbumArtist).id);
          lidarr.settle(artistId);
          lidarr.patchAlbum(albumOne, { artistId });
        });
        const result = await change(remove);
        expect(added).toBe(true);
        expect(sent("POST", kind)).toHaveLength(1);
        if (kind === "artist") {
          expect(result.status).toBe("ok");
          expect(sent("DELETE", `album/${albumOne}`)).toHaveLength(1);
        } else {
          // The new artist's first refresh may still recreate sibling albums.
          expect(outcome(result).items).toMatchObject([{ error: { code: "conflict" } }]);
          expect(sent("DELETE", /./u)).toEqual([]);
        }
      },
    );

    it(`remembers a confirmed ${toolset} add under another artist during the initial claim lookup`, async () => {
      const args = await addArgs(newAlbum, "album");
      const remove = await deletion();
      heldArtist().path = "/music/shared/child";
      await editAlbumCandidate(newAlbum, (row) => ({
        ...row,
        artist: { ...(row.artist as object), path: "/music/shared" },
      }));
      let added = false;
      lidarr.onRequest(async ({ route }) => {
        if (route !== "artist/17") return;
        lidarr.onRequest(undefined);
        added =
          toolset === "arr"
            ? (await change(args)).status === "ok"
            : (await addTitle(mediaContext(), { kind: "album", id: newAlbum })).outcome === "added";
      });
      const result = await change(remove);
      expect(added).toBe(true);
      expect(outcome(result).items).toMatchObject([{ error: { code: "conflict" } }]);
      expect(sent("DELETE", /./u)).toEqual([]);
      expect((await change(remove)).status).toBe("ok");
    });

    it.each([
      {
        kind: "artist",
        path: undefined,
        deleting: "/media/example/example-1/example-2/private",
        conflict: true,
      },
      {
        kind: "album",
        path: undefined,
        deleting: "/media/example/example-1/example-2/private",
        conflict: true,
      },
      {
        kind: "album",
        path: undefined,
        deleting: "/media/example/example-1/example-20/private",
        conflict: false,
      },
      {
        kind: "album",
        path: "D:/music/private/child",
        deleting: "d:\\MUSIC\\other\\..\\private\\",
        conflict: true,
      },
      { kind: "album", path: "/music/private", deleting: "/music//./private/", conflict: true },
      { kind: "album", path: "/music/private2", deleting: "/music/private", conflict: false },
      { kind: "album", path: "//music/private", deleting: "/music/private", conflict: true },
      {
        kind: "album",
        path: "//music/other/../private",
        deleting: "/music/private",
        conflict: true,
      },
      {
        kind: "album",
        path: "\\\\host\\music\\..\\private",
        deleting: "//host/music/private",
        conflict: true,
      },
      {
        kind: "album",
        path: "//host/other/private",
        deleting: "//host/music/private",
        conflict: true,
      },
      { kind: "album", path: "D:\\MUSIC\\private. ", deleting: "D:/music/private", conflict: true },
      {
        kind: "album",
        path: "D:/music/PRIVAT~1",
        deleting: "D:/music/private artist",
        conflict: true,
      },
    ] as const)(
      `checks the ${toolset} $kind destination $path against $deleting`,
      async ({ kind, path, deleting, conflict }) => {
        const id = kind === "artist" ? newArtist : newAlbum;
        const args = await addArgs(id, kind);
        const remove = await deletion();
        heldArtist().path = deleting;
        if (kind === "album") {
          await editAlbumCandidate(newAlbum, (row) => ({
            ...row,
            artist: { ...(row.artist as object), path },
          }));
        }
        let deleted: ToolResult<unknown> | undefined;
        lidarr.onRequest(async ({ route }) => {
          if (route !== `${kind}/lookup`) return;
          lidarr.onRequest(undefined);
          deleted = await change(remove);
        });
        const error =
          toolset === "arr"
            ? outcome(await change(args)).error
            : (
                await addTitle(
                  mediaContext(),
                  kind === "artist" ? { kind, id, albums: "all" } : { kind, id },
                )
              ).errors[0];
        expect(deleted?.status).toBe("ok");
        if (conflict) {
          expect(error).toMatchObject({
            code: "conflict",
            remediation: expect.stringMatching(/Wait for folder deletion/u),
          });
          expect(JSON.stringify(error)).not.toContain("private");
        } else {
          expect(error).toBeUndefined();
        }
        expect(sent("POST", kind)).toHaveLength(conflict ? 0 : 1);
      },
    );
  }

  it.each(["arr", "media", "monitor"])(
    "refuses an overlapping %s album add into an existing artist's folder before the deletion answers",
    async (toolset) => {
      const remove = await deletion();
      const second = lidarr.artists().find((artist) => artist.id === 18);
      if (!second) throw new Error("Expected another artist");
      heldArtist().path = "/music/private";
      second.path = "/music/private/child";
      const id =
        toolset === "monitor"
          ? String(lidarr.albums().find((row) => row.id === albumOne)?.foreignAlbumId)
          : newAlbum;
      if (toolset === "monitor") lidarr.patchAlbum(albumOne, { artistId: 18, monitored: false });
      await editAlbumCandidate(newAlbum, (row) => ({ ...row, foreignAlbumId: id, artist: second }));
      const args = await addArgs(id, "album");
      let failure: string | undefined;
      lidarr.onRequest(async ({ method }) => {
        if (method !== "DELETE") return;
        lidarr.onRequest(undefined);
        const error =
          toolset === "arr"
            ? outcome(await change(args)).error
            : (await addTitle(mediaContext(), { kind: "album", id })).errors[0];
        failure = error?.remediation;
      });
      expect((await change(remove)).status).toBe("ok");
      expect(failure).toMatch(/Wait for folder deletion/u);
      expect(lidarr.writes.map((write) => write.route)).toEqual(["artist/17"]);
    },
  );

  it("checks the current parent on a media claim retry when the first artist was deleted", async () => {
    const remove = await deletion();
    const second = lidarr.artists().find((artist) => artist.id === 18);
    if (!second) throw new Error("Expected another artist");
    second.path = "/different/folder";
    const rows = await recordedAlbumCandidates();
    lidarr.queueAlbumCandidates(
      [heldArtist(), second].map((artist) =>
        rows.map((row) => (row.foreignAlbumId === newAlbum ? { ...row, artist } : row)),
      ),
    );
    const { titleLocks } = context.state;
    const run = titleLocks.runAll;
    let deleted: ToolResult<unknown> | undefined;
    titleLocks.runAll = async (keys, action) => {
      if (keys.length === 2) {
        titleLocks.runAll = run;
        deleted = await change(remove);
      }
      return run(keys, action);
    };
    const added = await addTitle(mediaContext(), { kind: "album", id: newAlbum });
    expect(deleted?.status).toBe("ok");
    expect(added.outcome).toBe("added");
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({ id: 18 });
  });

  for (const toolset of ["arr", "media"] as const) {
    it.each(["artist", "album"] as const)(
      `protects the destination until the ${toolset} %s POST settles`,
      async (kind) => {
        const id = kind === "artist" ? newArtist : newAlbum;
        const args = await addArgs(id, kind);
        const remove = await deletion();
        heldArtist().path = "/media/example/example-1/example-2/private";
        if (kind === "album") {
          await editAlbumCandidate(newAlbum, (row) => ({
            ...row,
            artist: {
              ...(row.artist as object),
              path: "/media/example/example-1/example-2/private/child",
            },
          }));
        }
        let refused: ToolResult<unknown> | undefined;
        lidarr.onRequest(async ({ method }) => {
          if (method === "POST") refused = await change(remove);
        });
        const error =
          toolset === "arr"
            ? outcome(await change(args)).error
            : (
                await addTitle(
                  mediaContext(),
                  kind === "artist" ? { kind, id, albums: "all" } : { kind, id },
                )
              ).errors[0];
        expect(error).toBeUndefined();
        expect(refused?.applications[0]?.items).toMatchObject([
          { error: { code: "conflict" }, warnings: [] },
        ]);
        expect(JSON.stringify(refused)).not.toContain("private");
        expect(refused?.mutation?.receipt?.state).toBe("failed");
        expect(sent("DELETE", /./u)).toEqual([]);
        expect((await change(remove)).status).toBe("ok");
      },
    );

    it.each([
      [400, "upstream_rejection"],
      [409, "conflict"],
    ])(`releases a failed ${toolset} add during deletion validation (%i)`, async (status, code) => {
      const args = await addArgs(newArtist, "artist");
      const remove = await deletion();
      heldArtist().path = "/media/example/example-1/example-2/private";
      lidarr.fail({ method: "POST", route: "artist", status, body: {} });
      let failure: string | undefined;
      let reads = 0;
      lidarr.onRequest(async ({ route }) => {
        if (route !== "artist/17" || ++reads !== 2) return;
        const error =
          toolset === "arr"
            ? outcome(await change(args)).error
            : (await addTitle(mediaContext(), { kind: "artist", id: newArtist, albums: "all" }))
                .errors[0];
        failure = error?.code;
      });
      const result = await change(remove);
      expect(failure).toBe(code);
      expect(result.status).toBe("ok");
    });
  }

  it.each(["artist/18", "album/monitor", "after add"])(
    "guards the moved album when a validated deletion resumes at %s",
    async (resume) => {
      const remove = { ...(await deletion()), items: [(await albumRecord(albumOne)).reference] };
      const id = String(lidarr.albums().find((row) => row.id === albumOne)?.foreignAlbumId);
      let release!: () => void;
      const validation = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready!: () => void;
      const reading = new Promise<void>((resolve) => {
        ready = resolve;
      });
      lidarr.onRequest(({ route }) => {
        if (route === "trackfile") {
          ready();
          return validation;
        }
        if (route === resume) {
          release();
          return deleting;
        }
        return undefined;
      });
      const deleting = change(remove);
      await reading;
      // Deletion holds artist 17, but the add finds the album under 18.
      lidarr.patchAlbum(albumOne, { artistId: 18, monitored: false });
      const added = await addTitle(mediaContext(), { kind: "album", id });
      release();
      const result = await deleting;
      if (resume === "artist/18") {
        expect(result.status).toBe("ok");
        expect(added.errors).toMatchObject([
          { code: "conflict", remediation: expect.stringMatching(/Wait for file deletion/u) },
        ]);
        expect(sent("PUT", "album/monitor")).toEqual([]);
      } else {
        expect(added.outcome).toBe("added");
        expect(outcome(result).items).toMatchObject([{ error: { code: "conflict" } }]);
        expect(sent("DELETE", /./u)).toEqual([]);
      }
    },
  );

  it("applies the configured write delay after the request hook settles", async () => {
    const remove = await deletion();
    const delay = 73;
    lidarr.delayWrites(delay);
    const timers = vi.spyOn(globalThis, "setTimeout");
    let scheduledBeforeRelease: boolean | undefined;
    lidarr.onRequest(async ({ method }) => {
      if (method !== "DELETE") return;
      await artistRecord();
      scheduledBeforeRelease = timers.mock.calls.some(([, ms]) => ms === delay);
    });
    try {
      expect((await change(remove)).status).toBe("ok");
      expect(scheduledBeforeRelease).toBe(false);
      expect(timers.mock.calls.some(([, ms]) => ms === delay)).toBe(true);
    } finally {
      timers.mockRestore();
    }
  });

  it.each(["GET", "DELETE", "installed"])(
    "answers a rejected %s hook and surfaces the error on close",
    async (scenario) => {
      const instance = await startLidarrInstance();
      const failure = new Error("test hook failed");
      const method = scenario === "GET" ? "GET" : "DELETE";
      if (scenario === "installed")
        instance.fail({ method, route: "artist/17", status: 400, body: {}, neverServed: true });
      instance.onRequest(async () => {
        throw failure;
      });
      try {
        const response = await fetch(`${instance.url}/api/v1/artist/17`, {
          method,
          headers: { "X-Api-Key": instance.apiKey },
          signal: AbortSignal.timeout(3000),
        });
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain(failure.message);
        expect(instance.writes).toEqual([]);
      } finally {
        await expect(instance.close()).rejects.toBe(failure);
      }
    },
  );

  it("waits for a request hook before answering a refused deletion", async () => {
    const args = await deletion();
    lidarr.fail({ method: "DELETE", route: "artist/17", status: 400, body: {} });
    const order: string[] = [];
    let hook: Promise<void> | undefined;
    lidarr.onRequest(({ method }) => {
      if (method !== "DELETE") return;
      hook = (async () => {
        await artistRecord();
        await artistRecord();
        order.push("released");
      })();
      return hook;
    });
    const result = await change(args);
    order.push("answered");
    await hook;
    expect(outcome(result).items?.[0]?.status).toBe("error");
    expect(order).toEqual(["released", "answered"]);
  });
});

describe("the files of a deleted album", () => {
  async function deletion() {
    return {
      intent: "delete_media",
      mode: "apply",
      items: [(await albumRecord(albumOne)).reference],
      deleteFiles: true,
      addImportListExclusion: false,
    };
  }

  it("rejects a deletion if the parent read returns a different artist id", async () => {
    const remove = await deletion();
    lidarr.fail({
      method: "GET",
      route: "artist/17",
      status: 200,
      body: { ...heldArtist(), id: 99 },
    });
    expect(outcome(await change(remove)).items).toMatchObject([
      { error: { code: "unexpected_response" } },
    ]);
    expect(sent("DELETE", /./u)).toEqual([]);
  });

  it("refuses to send a media album add under a stale local artist id", async () => {
    await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...heldArtist() } }));
    lidarr.fail({
      method: "GET",
      route: "artist/17",
      status: 200,
      body: { ...heldArtist(), id: 99 },
    });
    const added = await addTitle(mediaContext(), { kind: "album", id: newAlbum });
    expect(added.errors).toMatchObject([{ code: "conflict" }]);
    expect(sent("POST", "album")).toEqual([]);
  });

  it.each(["accepted", "monitor refused", "search refused", "monitor lost", "search lost"])(
    "guards the monitoring and search of an album moved during deletion validation (%s)",
    async (reply) => {
      const remove = await deletion();
      const id = String(lidarr.albums().find((row) => row.id === albumOne)?.foreignAlbumId);
      let reads = 0;
      if (reply === "monitor refused" || reply === "search refused") {
        const monitor = reply === "monitor refused";
        lidarr.fail({
          method: monitor ? "PUT" : "POST",
          route: monitor ? "album/monitor" : "command",
          status: 400,
          body: {},
        });
      }
      lidarr.onRequest(async ({ method, route }) => {
        if (method === "PUT") lidarr.loseWriteAnswers(reply === "monitor lost");
        if (method === "POST") lidarr.loseWriteAnswers(reply === "search lost");
        if (method === "GET" && route === "album/63" && ++reads === 2) {
          lidarr.patchAlbum(albumOne, { artistId: 18, monitored: false });
        }
        if (route !== "trackfile" || reads !== 2) return;
        await addTitle(mediaContext(), { kind: "album", id });
        lidarr.loseWriteAnswers(false);
      });
      const removed = await change(remove);
      expect(reads).toBe(3);
      expect(sent("PUT", "album/monitor")).toHaveLength(1);
      expect(sent("POST", "command")).toHaveLength(reply === "monitor refused" ? 0 : 1);
      if (reply !== "monitor refused") {
        expect(outcome(removed).items).toMatchObject([{ error: { code: "conflict" } }]);
        expect(sent("DELETE", /./u)).toEqual([]);
      } else {
        expect(removed.status).toBe("ok");
      }
    },
  );

  for (const toolset of ["arr", "media"] as const) {
    it(`blocks direct artist recreation in ${toolset} even when the new folder is disjoint`, async () => {
      const remove = await deletion();
      const args = await addArgs(newArtist, "artist");
      const artist = heldArtist();
      const oldId = artist.foreignArtistId;
      artist.foreignArtistId = newArtist;
      artist.path = "/old/artist";
      for (const file of lidarr.trackFiles()) {
        if (file.albumId === albumOne) file.path = "/old/artist/file";
      }
      let removed: ToolResult<unknown> | undefined;
      lidarr.onRequest(async ({ route }) => {
        // Overlap the initial application probe, before the add holds the artist.
        if (route !== "system/status") return;
        lidarr.onRequest(undefined);
        removed = await change(remove);
        artist.foreignArtistId = oldId;
      });
      const error =
        toolset === "arr"
          ? outcome(
              await change(
                args,
                createTestToolContext({
                  environment: lidarrInstanceEnvironment(lidarr),
                  state: context.state,
                }),
              ),
            ).error
          : (await addTitle(mediaContext(), { kind: "artist", id: newArtist, albums: "all" }))
              .errors[0];
      expect(removed?.status).toBe("ok");
      expect(error).toMatchObject({
        code: "conflict",
        remediation: expect.stringMatching(/Wait for file deletion/u),
      });
      expect(sent("POST", "artist")).toEqual([]);
    });

    it.each(["same artist", "sibling", "outside", "disjoint"] as const)(
      `checks the ${toolset} album destination during background file deletion (%s)`,
      async (scenario) => {
        const remove = await deletion();
        const args = await addArgs(newAlbum, "album");
        const artist = heldArtist();
        // An artist moved without its tracks, or whose files all moved with it.
        artist.path = "/old/artist";
        for (const file of lidarr.trackFiles()) {
          if (file.albumId === albumOne) {
            file.path = scenario === "outside" ? "/elsewhere/file" : "/old/artist/file";
          }
        }
        const original = artist.foreignArtistId;
        if (scenario === "same artist") artist.foreignArtistId = newAlbumArtist;
        if (scenario === "sibling") {
          await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...artist } }));
        }
        let removed: ToolResult<unknown> | undefined;
        lidarr.onRequest(async ({ route }) => {
          if (route !== "album/lookup") return;
          lidarr.onRequest(undefined);
          removed = await change(remove);
          // The old artist disappeared or was filed under another id in the meantime.
          artist.foreignArtistId = original;
        });
        const error =
          toolset === "arr"
            ? outcome(await change(args)).error
            : (await addTitle(mediaContext(), { kind: "album", id: newAlbum })).errors[0];
        expect(removed?.status).toBe("ok");
        if (scenario === "same artist" || scenario === "outside") {
          expect(error).toMatchObject({
            code: "conflict",
            remediation: expect.stringMatching(/Wait for file deletion/u),
          });
          expect(sent("POST", "album")).toEqual([]);
        } else {
          expect(error).toBeUndefined();
          expect(sent("POST", "album")).toHaveLength(1);
        }
      },
    );

    it.each([
      "accepted",
      "refused",
      "conflict",
      "lost",
      "malformed",
      "empty",
      ...(toolset === "arr" ? (["route missing"] as const) : []),
    ] as const)(
      `accounts for the ${toolset} add across a deletion claim retry (%s)`,
      async (reply) => {
        const remove = await deletion();
        const args = await addArgs(newAlbum, "album");
        let reads = 0;
        lidarr.onRequest(async ({ method, route }) => {
          if (method !== "GET") return;
          if (route === "album/63" && ++reads === 2) lidarr.patchAlbum(albumOne, { artistId: 18 });
          if (route !== "trackfile" || reads !== 2) return;
          // The deletion must repeat its validation under the new artist.
          // That read cannot see a different artist created under a shared root.
          if (reply === "lost") lidarr.loseWriteAnswers(true);
          if (reply !== "accepted" && reply !== "lost") {
            lidarr.fail({
              method: "POST",
              route: "album",
              status: {
                refused: 400,
                "route missing": 404,
                conflict: 409,
                malformed: 201,
                empty: 201,
              }[reply],
              body: reply === "empty" ? undefined : {},
            });
          }
          if (toolset === "arr") await change(args);
          else await addTitle(mediaContext(), { kind: "album", id: newAlbum });
          lidarr.loseWriteAnswers(false);
        });
        const removed = await change(remove);
        expect(reads).toBe(3);
        expect(sent("POST", "album")).toHaveLength(1);
        if (reply === "refused" || reply === "route missing") {
          expect(removed.status).toBe("ok");
        } else {
          expect(outcome(removed).items).toMatchObject([{ error: { code: "conflict" } }]);
          expect(sent("DELETE", /./u)).toEqual([]);
          expect((await change(remove)).status).toBe("ok");
        }
      },
    );
  }
});

describe("one writer per new artist", () => {
  it.each(["arr", "media"])(
    "remembers an artist deletion during the first %s album lookup",
    async (toolset) => {
      const artist = await artistRecord();
      await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...heldArtist() } }));
      const args = await addArgs(newAlbum, "album");
      let deletion: ToolResult<unknown> | undefined;
      lidarr.onRequest(async ({ route }) => {
        if (route !== "album/lookup") return;
        lidarr.onRequest(undefined);
        deletion = await change({
          intent: "delete_media",
          mode: "apply",
          items: [artist.reference],
          deleteFiles: true,
          addImportListExclusion: false,
        });
      });
      const error =
        toolset === "media"
          ? (await addTitle(mediaContext(), { kind: "album", id: newAlbum })).errors[0]
          : outcome(await change(args)).error;
      expect(deletion?.status).toBe("ok");
      expect(error?.code).toBe("conflict");
      expect(error?.message).toMatch(/folder/u);
      expect(sent("POST", "album")).toEqual([]);
    },
  );

  it("protects a deleted album even when metadata files it under another artist before the answer", async () => {
    const selected = await albumRecord(albumOne);
    const id = String(lidarr.albums().find((row) => row.id === albumOne)?.foreignAlbumId);
    // After removal, the metadata source reports a different artist for the album.
    await editAlbumCandidate(newAlbum, (row) => ({ ...row, foreignAlbumId: id }));
    const args = await addArgs(id, "album");
    const { state } = context;
    const errors: (string | undefined)[] = [];
    const deleting = createTestToolContext({
      environment: lidarrInstanceEnvironment(lidarr),
      state,
      fetch: async (input, init) => {
        const reply = await fetch(input, init);
        if (init.method === "DELETE") {
          errors.push(errorCode(await change(args)));
          const added = await addTitle(mediaContext(), { kind: "album", id });
          errors.push(added.errors[0]?.code);
        }
        return reply;
      },
    });
    const result = await change(
      {
        intent: "delete_media",
        mode: "apply",
        items: [selected.reference],
        deleteFiles: true,
        addImportListExclusion: false,
      },
      deleting,
    );
    expect(result.status).toBe("ok");
    expect(errors).toEqual(["conflict", "conflict"]);
    expect(sent("POST", "album")).toEqual([]);
  });

  it("marks a successful deletion for adds queued during a later rejected item", async () => {
    const selected = await albumRecord(albumOne);
    const refused = await albumRecord(albumTwo);
    const id = String(lidarr.albums().find((row) => row.id === albumOne)?.foreignAlbumId);
    await editAlbumCandidate(newAlbum, (row) => ({
      ...row,
      foreignAlbumId: id,
      artist: { ...heldArtist() },
    }));
    const args = await addArgs(id, "album");
    const { titleLocks } = context.state;
    let added: ReturnType<typeof change> | undefined;
    lidarr.fail({ method: "DELETE", route: "album/64", status: 400, body: {} });
    lidarr.onRequest(({ method, route }) => {
      if (method === "DELETE" && route === "album/64") added = change(args);
    });
    const selection = {
      intent: "delete_media",
      mode: "apply",
      items: [selected.reference, refused.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    };
    const result = await change(selection);
    expect(result.status).toBe("partial");
    expect(outcome(result).items).toMatchObject([
      { status: "ok", warnings: expect.arrayContaining([expect.stringMatching(/Wait/u)]) },
      { status: "error", warnings: [] },
    ]);
    expect((await added)?.applications[0]?.error?.remediation).toMatch(/Wait for file deletion/u);
    expect(sent("POST", "album")).toEqual([]);
    expect(addingParents(titleLocks, "album", id)).toEqual([]);
    expect(outcome(await change(selection)).items).toEqual(outcome(result).items);
    expect(sent("DELETE", /album/u)).toHaveLength(2);
  });

  it.each([
    { lost: false, sibling: false },
    { lost: true, sibling: false },
    { lost: false, sibling: true },
  ])(
    "guards both queued adds during background album deletion ($lost, $sibling)",
    async ({ lost, sibling }) => {
      const selected = await albumRecord(sibling ? albumTwo : albumOne);
      const id = "00000000-0000-4000-8000-000000000001";
      // Keep the recorded parent in the lookup after its album leaves the library.
      await editAlbumCandidate(newAlbum, (row) => ({
        ...row,
        foreignAlbumId: id,
        artist: { ...heldArtist() },
      }));
      const addition = await addArgs(id, "album", { searchOnAdd: true });
      const { titleLocks } = context.state;
      const media = mediaContext();
      lidarr.loseWriteAnswers(lost);
      const run = titleLocks.run;
      let arr: ReturnType<typeof change> | undefined;
      const addMedia = () => addTitle(media, { kind: "album", id });
      let adding: ReturnType<typeof addMedia> | undefined;
      lidarr.onRequest(({ method }) => {
        if (method !== "DELETE") return;
        const ready = new Promise<void>((resolve) => {
          let queued = 0;
          titleLocks.run = (key, action) => {
            if (++queued === 2) resolve();
            return run(key, action);
          };
        });
        arr = change(addition);
        adding = addMedia();
        return ready;
      });
      const deletion = await change({
        intent: "delete_media",
        mode: "apply",
        items: [selected.reference],
        deleteFiles: true,
        addImportListExclusion: false,
      });
      expect(deletion.status).toBe(lost ? "error" : "ok");
      const [arrResult, mediaResult] = await Promise.all([arr, adding]);
      if (sibling) {
        expect(arrResult?.applications[0]?.error?.message).toContain("already in this library");
        expect(mediaResult?.errors).toEqual([]);
      } else {
        expect(arrResult?.applications[0]?.error?.remediation).toMatch(/Wait for file deletion/u);
        expect(mediaResult?.errors).toMatchObject([
          { code: "conflict", remediation: expect.stringMatching(/Wait for file deletion/u) },
        ]);
        expect(sent("POST", "album")).toEqual([]);
        lidarr.loseWriteAnswers(false);
        expect((await change(addition)).status).toBe("ok");
      }
    },
  );

  it.each([true, false])(
    "guards artist adds in both toolsets only when deletion could have started (refused: %s)",
    async (refused) => {
      const artist = await artistRecord();
      const id = String(heldArtist().foreignArtistId);
      await editAlbumCandidate(newAlbum, (row) => ({ ...row, artist: { ...heldArtist() } }));
      const args = await addArgs(id, "artist");
      if (refused) lidarr.fail({ method: "DELETE", route: "artist/17", status: 400, body: {} });
      const addArtist = () => addTitle(mediaContext(), { kind: "artist", id, albums: "all" });
      let arr: ReturnType<typeof change> | undefined;
      let media: ReturnType<typeof addArtist> | undefined;
      lidarr.onRequest(({ method }) => {
        if (method !== "DELETE") return;
        arr = change(args);
        media = addArtist();
      });
      const result = await change({
        intent: "delete_media",
        mode: "apply",
        items: [artist.reference],
        deleteFiles: true,
        addImportListExclusion: false,
      });
      const [arrResult, mediaResult] = await Promise.all([arr, media]);
      if (refused) {
        expect(outcome(result).items?.[0]?.warnings).toEqual([]);
        expect(arrResult?.applications[0]?.error?.message).toContain("already in this library");
        expect(mediaResult?.outcome).toBe("already_in_library");
      } else {
        expect(arrResult?.applications[0]?.error?.remediation).toMatch(/Wait for folder deletion/u);
        expect(mediaResult?.errors).toMatchObject([
          { code: "conflict", remediation: expect.stringMatching(/folder deletion/u) },
        ]);
      }
      expect(sent("POST", "artist")).toEqual([]);
    },
  );

  it.each([true, false])(
    "rejects a queued arr add if an artist folder may be deleted (answer lost: %s)",
    async (lost) => {
      const artist = await artistRecord();
      await editAlbumCandidate(newAlbum, (record) => ({ ...record, artist: { ...heldArtist() } }));
      const addition = await addArgs(newAlbum, "album");
      lidarr.loseWriteAnswers(lost);
      const { titleLocks } = context.state;
      const run = titleLocks.run;
      let queued!: () => void;
      const ready = new Promise<void>((resolve) => {
        queued = resolve;
      });
      let adding: ReturnType<typeof change> | undefined;
      lidarr.onRequest(({ method, route }) => {
        if (method !== "DELETE" || route !== "artist/17") return;
        titleLocks.run = (key, action) => {
          queued();
          return run(key, action);
        };
        adding = change(addition);
        return ready;
      });
      const deletion = await change({
        intent: "delete_media",
        mode: "apply",
        items: [artist.reference],
        deleteFiles: true,
        addImportListExclusion: false,
      });
      expect(deletion.status).toBe(lost ? "error" : "ok");
      if (lost)
        expect(deletion.applications[0]?.items?.[0]?.warnings[0]).toMatch(
          /may.*background.*Wait for folder deletion/u,
        );
      expect((await adding)?.applications[0]?.error?.code).toBe("conflict");
      expect(sent("POST", "album")).toEqual([]);
      lidarr.loseWriteAnswers(false);
      expect((await change(addition)).status).toBe("ok");
    },
  );

  it("runs an artist deletion and an album add of that artist one after the other, the add deciding from what the deletion left", async () => {
    // An album candidate nesting the held artist: an unobserved state built
    // from recorded records.
    const artist = await artistRecord();
    const claim = titleLockKey("artist", String(heldArtist().foreignArtistId));
    await editAlbumCandidate(newAlbum, (record) => ({ ...record, artist: { ...heldArtist() } }));
    const addition = await addArgs(newAlbum, "album");
    const recording = recordingContext();
    lidarr.delayWrites(40);

    const deleting = change(
      {
        intent: "delete_media",
        mode: "apply",
        items: [artist.reference],
        deleteFiles: false,
        addImportListExclusion: false,
      },
      recording.context,
    );
    // The add starts once the deletion holds the claim and has reached the instance.
    await until(() => sent("DELETE", `artist/${recordedArtist}`).length === 1);
    const adding = change(addition, recording.context);
    const [deleted, added] = await Promise.all([deleting, adding]);

    expect(deleted.status).toBe("ok");
    expect(added.status).toBe("ok");
    expect(recording.holds.map((hold) => hold.keys)).toEqual([[claim], [claim]]);
    const [first, second] = [...recording.holds].sort((a, b) => a.started - b.started);
    expect(second?.started).toBeGreaterThan(first?.ended ?? Number.POSITIVE_INFINITY);
    // The add read the artist after the deletion had removed it, so it sent
    // the artist as new rather than the record that was gone by then.
    expect(lidarr.writes.map((write) => `${write.method} ${write.route}`)).toEqual([
      `DELETE artist/${recordedArtist}`,
      "POST album",
    ]);
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({
      addOptions: { albumsToMonitor: [newAlbum] },
    });
  });

  it("serializes two overlapping adds of one new artist's albums, refusing the second while the artist is pending", async () => {
    await twoAlbumsOfOneNewArtist();
    const first = await addArgs(newAlbum, "album");
    const second = await addArgs(otherNewAlbum, "album");
    const recording = recordingContext();
    lidarr.delayWrites(40);

    const results = await Promise.all([
      change(first, recording.context),
      change(second, recording.context),
    ]);

    // Both claimed the one artist before either read whether it exists.
    expect(recording.asked).toEqual([[`artist:${newAlbumArtist}`], [`artist:${newAlbumArtist}`]]);
    const [earlier, later] = [...recording.holds].sort((a, b) => a.started - b.started);
    expect(later?.started).toBeGreaterThan(earlier?.ended ?? Number.POSITIVE_INFINITY);
    expect(results.map((result) => result.status).sort()).toEqual(["error", "ok"]);
    const refused = results.find((result) => result.status === "error");
    expect(refused === undefined ? undefined : outcome(refused).error?.message).toContain(
      "still applying",
    );
    // The refused add found the artist only because it read after the first
    // had created it: its read of the artist came after the one create.
    const create = lidarr.requests.findIndex((request) => request.method === "POST");
    const reads = lidarr.requests
      .map((request, index) => ({ request, index }))
      .filter(({ request }) => request.route === "artist" && request.query.mbId === newAlbumArtist);
    expect(reads.at(-1)?.index).toBeGreaterThan(create);
    expect(sent("POST", "album")).toHaveLength(1);
    expect(artistsBy(newAlbumArtist)).toHaveLength(1);
    expect(context.state.titleLocks.size).toBe(0);
  });

  it("answers two identical overlapping applies from one receipt, sending the add once", async () => {
    const args = await addArgs(newAlbum, "album");
    lidarr.delayWrites(40);

    const [first, second] = await Promise.all([change(args), change(args)]);

    expect(first.status).toBe("ok");
    expect(second.mutation?.receipt?.reference).toBe(first.mutation?.receipt?.reference);
    expect(sent("POST", "album")).toHaveLength(1);
  });

  it("sends one create when an artist add overlaps an add of one of its albums", async () => {
    const artistAdd = await addArgs(newAlbumArtist, "artist");
    const albumAdd = await addArgs(newAlbum, "album");
    const recording = recordingContext();
    lidarr.delayWrites(40);

    const results = await Promise.all([
      change(artistAdd, recording.context),
      change(albumAdd, recording.context),
    ]);

    expect(recording.asked).toEqual([[`artist:${newAlbumArtist}`], [`artist:${newAlbumArtist}`]]);
    expect([...sent("POST", "artist"), ...sent("POST", "album")]).toHaveLength(1);
    expect(results.map((result) => result.status).sort()).toEqual(["error", "ok"]);
    expect(artistsBy(newAlbumArtist)).toHaveLength(1);
  });

  it("takes one claim for an artist a write and an album add spell in different case and spacing", async () => {
    // An album candidate nesting the recorded artist, its id upper-cased and
    // padded: an unobserved state, two spellings of one MusicBrainz id.
    const artist = await artistRecord();
    const id = String(heldArtist().foreignArtistId);
    await editAlbumCandidate(newAlbum, (record) => ({
      ...record,
      artist: { ...heldArtist(), foreignArtistId: `  ${id.toUpperCase()} ` },
    }));
    const addition = await addArgs(newAlbum, "album");
    const recording = recordingContext();
    lidarr.delayWrites(40);

    const [monitored, added] = await Promise.all([
      change(
        { intent: "set_monitoring", mode: "apply", items: [artist.reference], monitored: false },
        recording.context,
      ),
      change(addition, recording.context),
    ]);

    expect(monitored.status).toBe("ok");
    expect(added.status).toBe("ok");
    expect(recording.asked).toEqual([[`artist:${id}`], [`artist:${id}`]]);
    const [first, second] = [...recording.holds].sort((a, b) => a.started - b.started);
    expect(second?.started).toBeGreaterThan(first?.ended ?? Number.POSITIVE_INFINITY);
    // Filed under the held artist, as its own record reads.
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({
      id: Number(recordedArtist),
      foreignArtistId: id,
    });
    expect(artistsBy(id)).toHaveLength(1);
  });
});

describe("an album add whose artist changes between the claim and the read", () => {
  /**
   * The recorded candidates of `newAlbum`, each set nesting a different
   * artist: an unobserved state, a metadata source whose answer moved
   * between two reads.
   */
  async function versions(): Promise<readonly Record<string, unknown>[][]> {
    const recorded = await recordedAlbumCandidates();
    const artistOf = (album: string) =>
      recorded.find((record) => record.foreignAlbumId === album)?.artist;
    return [newAlbum, otherNewAlbum, "00000000-0000-4000-8000-000000000011"].map((source) =>
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum ? { ...record, artist: artistOf(source) } : record,
      ),
    );
  }

  function nestedArtistOf(set: readonly Record<string, unknown>[] | undefined): string {
    const found = set?.find((record) => record.foreignAlbumId === newAlbum)?.artist;
    return String((found as { foreignArtistId?: unknown } | undefined)?.foreignArtistId);
  }

  it.each(["arr", "media"])(
    "retains both parent hints when %s retries a claim and clears them on failure",
    async (toolset) => {
      const args = await addArgs(newAlbum, "album");
      const sets = await versions();
      lidarr.queueAlbumCandidates(sets);
      const { titleLocks } = context.state;
      const hints: (string[] | undefined)[] = [];
      lidarr.onRequest(({ route }) => {
        if (route === "album/lookup") hints.push(addingParents(titleLocks, "album", newAlbum));
      });
      if (toolset === "arr") {
        expect(errorCode(await change(args))).toBe("conflict");
      } else {
        const added = await addTitle(mediaContext(), { kind: "album", id: newAlbum });
        expect(added.errors).toMatchObject([{ code: "conflict" }]);
      }
      expect(hints).toEqual([[], [newAlbumArtist], [newAlbumArtist, nestedArtistOf(sets[1])]]);
      expect(addingParents(titleLocks, "album", newAlbum)).toEqual([]);
      expect(sent("POST", "album")).toEqual([]);
    },
  );

  it("takes the claim of the artist the read found, and adds under that one", async () => {
    const args = await addArgs(newAlbum, "album");
    const [first, second] = await versions();
    lidarr.queueAlbumCandidates([first ?? [], second ?? []]);
    const recording = recordingContext();

    const result = await change(args, recording.context);

    expect(result.status).toBe("ok");
    const moved = nestedArtistOf(second);
    expect(moved).not.toBe(newAlbumArtist);
    expect(recording.holds.map((hold) => hold.keys)).toEqual([
      [`artist:${newAlbumArtist}`],
      [`artist:${newAlbumArtist}`, `artist:${moved}`].sort(),
    ]);
    const posted = sent("POST", "album");
    expect(posted).toHaveLength(1);
    expect(bodyOf(posted[0]).artist).toMatchObject({ foreignArtistId: moved });
  });

  it("refuses as conflict, sending nothing, when the artist changes again", async () => {
    const args = await addArgs(newAlbum, "album");
    lidarr.queueAlbumCandidates(await versions());
    const recording = recordingContext();
    const before = lidarr.requests.length;

    const result = await change(args, recording.context);

    expect(errorCode(result)).toBe("conflict");
    expect(recording.holds).toHaveLength(2);
    expect(writesSince(before)).toEqual([]);
    expect(context.state.titleLocks.size).toBe(0);
  });
});

describe("the Lidarr add plan-and-apply matrix", () => {
  it("keeps a plan valid when the source respells an id it names", async () => {
    const planned = await change(await addArgs(newAlbum, "album", { mode: "plan" }));
    expect(planned.status).toBe("ok");
    // The same album and artist, written padded and upper-cased: an
    // unobserved state.
    await editAlbumCandidate(newAlbum, (record) => ({
      ...record,
      foreignAlbumId: ` ${newAlbum.toUpperCase()} `,
      artist: {
        ...(record.artist as object),
        foreignArtistId: ` ${newAlbumArtist.toUpperCase()} `,
      },
    }));

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
  });

  it("refuses a plan whose disclosed artist has since become a different one", async () => {
    const planned = await change(await addArgs(newAlbum, "album", { mode: "plan" }));
    await editAlbumCandidate(newAlbum, (record) => ({
      ...record,
      artist: { ...(record.artist as object), artistName: "Example Renamed" },
    }));

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(sent("POST", "album")).toEqual([]);
  });

  it("answers a repeat from its receipt and sends the add once", async () => {
    const args = await addArgs(newAlbum, "album");
    const first = await change(args);
    const second = await change(args);

    expect(first.mutation?.receipt?.reference).toBe(second.mutation?.receipt?.reference);
    expect(outcome(second).warnings).toContain(
      "this exact request already settled as succeeded in an earlier call; its receipt is returned and nothing was sent again",
    );
    expect(sent("POST", "album")).toHaveLength(1);
  });

  it.each([
    ["artist", newArtist],
    ["album", newAlbum],
  ] as const)(
    "leaves an %s add whose answer was lost unknown, lists its effects, and answers its repeat from the receipt",
    async (kind, id) => {
      const args = await addArgs(id, kind);
      const planned = await change({ ...args, mode: "plan" });
      const before = lidarr.requests.length;
      lidarr.loseWriteAnswers(true);
      const lost = await change(args);
      lidarr.loseWriteAnswers(false);

      expect(writesSince(before).map(({ method, route }) => [method, route])).toEqual([
        ["POST", kind],
      ]);
      expect(errorCode(lost)).toBe("unavailable_application");
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(summaries(lost)).not.toEqual([]);
      expect(lost.mutation?.requestedEffects).toEqual(planned.mutation?.requestedEffects);
      const repeated = await change(args);
      expect(repeated.mutation?.receipt?.reference).toBe(lost.mutation?.receipt?.reference);
      expect(summaries(repeated)).toEqual([]);
      expect(sent("POST", kind)).toHaveLength(1);
      expect(context.state.titleLocks.size).toBe(0);
    },
  );

  it("carries nothing an instance's answer said into the result", async () => {
    const args = await addArgs(newArtist, "artist");
    lidarr.fail({
      method: "POST",
      route: "artist",
      status: 503,
      body: { message: "LidarrAPI down at http://user:secret-token@lidarr.example.invalid" },
    });
    const result = await change(args);

    expect(errorCode(result)).toBe("metadata_unavailable");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain(lidarr.apiKey);
    expect(serialized).not.toContain("127.0.0.1");
  });
});

describe("Lidarr deletions resting on a read that fails or a row the server cannot read", () => {
  /** One recorded track file of each of the recorded artist's two albums. */
  async function filesOfTwoAlbums() {
    const files = (await view({
      view: "track_files",
      artist: (await artistRecord()).reference,
    })) as readonly (Published & { lidarr?: { albumId?: number } })[];
    const byAlbum = new Map<string, Published>();
    for (const file of files) {
      byAlbum.set(String(file.lidarr?.albumId), file);
    }
    const [first, second] = [...byAlbum.values()];
    const held = lidarr.trackFiles().find((file) => String(file.id) === first?.id);
    if (first === undefined || second === undefined || held === undefined) {
      throw new Error("Expected track files of two albums");
    }
    return { first, second, held };
  }

  it("groups a track file by its album even when another of its fields cannot be read, deleting neither file of two albums", async () => {
    for (const [field, value] of [
      ["path", 42],
      ["relativePath", 42],
      ["quality", "not-a-quality"],
    ] as const) {
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
      const { first, second, held } = await filesOfTwoAlbums();
      // A track file row with one field the server cannot read: an unobserved state.
      held[field] = value;

      for (const mode of ["plan", "apply"]) {
        const result = await change({
          intent: "delete_file",
          mode,
          files: [first.reference, second.reference],
        });
        expect(errorCode(result), `${field} ${mode}`).toBe("invalid_input");
        expect(outcome(result).error?.message, `${field} ${mode}`).toContain("same album");
      }
      expect(writesSince(0), field).toEqual([]);
    }
  });

  it("fails an album deletion with its files whose files cannot be read, sending nothing and planning nothing as empty", async () => {
    const album = await albumRecord(albumOne);
    const args = {
      intent: "delete_media",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    };
    // The album's track files unreadable once: an unobserved state.
    lidarr.fail({ method: "GET", route: "trackfile", status: 503, body: {}, times: 1 });

    const planned = await change({ ...args, mode: "plan" });
    expect(planned.applications[0]?.items?.[0]?.status).toBe("error");
    expect(summaries(planned)).toContain("remove 0 record(s) from the library");

    // Read again, the files are there, so the plan rested on no empty file set.
    const stale = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(errorCode(stale)).toBe("stale_plan");

    lidarr.fail({ method: "GET", route: "trackfile", status: 503, body: {}, times: 1 });
    const applied = await change({ ...args, mode: "apply" });
    expect(applied.applications[0]?.items?.[0]?.status).toBe("error");
    expect(sent("DELETE", `album/${albumOne}`)).toEqual([]);
    expect(writesSince(0)).toEqual([]);
  });

  it("refuses a track-file deletion whose artist cannot be claimed, sending nothing and holding no claim", async () => {
    const files = await view({ view: "track_files", artist: (await artistRecord()).reference });
    const file = files[0] as (Published & { lidarr?: { albumId?: number } }) | undefined;
    const albumId = Number(file?.lidarr?.albumId);
    const cases: readonly [string, () => () => void][] = [
      [
        "album read fails",
        () => {
          lidarr.fail({ method: "GET", route: `album/${albumId}`, status: 503, body: {} });
          return () => undefined;
        },
      ],
      [
        "album names no artist",
        () => {
          const artistId = lidarr.albums().find((record) => record.id === albumId)?.artistId;
          lidarr.patchAlbum(albumId, { artistId: 0 });
          return () => lidarr.patchAlbum(albumId, { artistId });
        },
      ],
      [
        "artist names no MusicBrainz id",
        () => {
          const artist = heldArtist();
          const id = artist.foreignArtistId;
          artist.foreignArtistId = undefined;
          return () => {
            artist.foreignArtistId = id;
          };
        },
      ],
    ];
    for (const [label, arrange] of cases) {
      // Each an unobserved state built from the recorded records.
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
      const fresh = await view({ view: "track_files", artist: (await artistRecord()).reference });
      const restore = arrange();

      const result = await change({
        intent: "delete_file",
        mode: "apply",
        files: [fresh[0]?.reference],
      });

      expect(result.status, label).toBe("error");
      expect(sent("DELETE", /^trackfile/u), label).toEqual([]);
      expect(context.state.titleLocks.size, label).toBe(0);
      restore();
    }
  });

  it("answers a repeat of an album deletion with its files from the receipt, the files still unconfirmed", async () => {
    const album = await albumRecord(albumOne);
    const args = {
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: true,
    };

    const applied = await change(args);
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    const item = applied.applications[0]?.items?.[0];
    expect(item?.warnings).toContain(
      "the record was removed; deletion of its files was requested and is unconfirmed",
    );
    expect(JSON.stringify(applied)).not.toMatch(/files (were|are) deleted/u);

    const before = lidarr.requests.length;
    const repeated = await change(args);
    expect(repeated.mutation?.receipt?.reference).toBe(applied.mutation?.receipt?.reference);
    expect(repeated.applications[0]?.items?.[0]).toEqual(item);
    expect(writesSince(before)).toEqual([]);
    expect(sent("DELETE", `album/${albumOne}`)).toHaveLength(1);
  });
});

/** An artist is read on its own route, one record and never a page. */
describe("a tag edit over an artist's current tags", () => {
  const unknownTags = [
    ["missing", undefined],
    ["null", null],
    ["not a list", "1"],
    ["a list holding null", [1, null]],
    ["a list holding text", [1, "2"]],
    ["a list holding a fraction", [1, 1.5]],
    ["a list holding zero", [1, 0]],
    ["a list holding a negative number", [1, -2]],
  ] as const;

  /** Two artists and two tags on the instance, which the recorded one held none of. */
  async function setUp() {
    lidarr.replaceConfiguration("tag", [
      { id: 1, label: "example-tag" },
      { id: 2, label: "example-other" },
    ]);
    const observed = await call(observeTool, { domain: "tags", applications: ["lidarr"] });
    const [own, added] =
      (outcome(observed).data as { records?: { reference: string }[] }).records ?? [];
    const subject = await artistRecord();
    const other = await artistRecord("1");
    artist("1").tags = [1];
    return { own: own?.reference, added: added?.reference, subject, other };
  }

  function artist(id: string): Record<string, unknown> {
    const found = lidarr.artists().find((record) => String(record.id) === id);
    if (found === undefined) {
      throw new Error(`The library holds no artist ${id}`);
    }
    return found;
  }

  const itemErrors = (result: ToolResult<unknown>) =>
    outcome(result).items?.map((item) => item.error?.code);

  it.each(unknownTags)(
    "refuses an artist whose tags are %s and edits the one beside it",
    async (_state, tags) => {
      const { own, added, subject, other } = await setUp();
      artist(recordedArtist).tags = tags;
      const before = lidarr.requests.length;

      const removal = await change({
        intent: "edit_media",
        mode: "apply",
        items: [subject.reference],
        changes: { monitored: false, tags: { remove: [own] } },
      });
      expect(itemErrors(removal)).toEqual(["unexpected_response"]);
      expect(writesSince(before)).toEqual([]);

      const result = await change({
        intent: "edit_media",
        mode: "apply",
        items: [subject.reference, other.reference],
        changes: { tags: { add: [added] } },
      });

      expect(result.status).toBe("partial");
      expect(itemErrors(result)).toEqual(["unexpected_response", undefined]);
      const [put, ...more] = writesSince(before);
      expect(more).toEqual([]);
      expect(put).toMatchObject({ method: "PUT", route: "artist/1", body: { tags: [1, 2] } });
    },
  );

  it("refuses a plan whose artist no longer says which tags it has", async () => {
    const { added, subject } = await setUp();
    const planned = await change({
      intent: "edit_media",
      mode: "plan",
      items: [subject.reference],
      changes: { tags: { add: [added] } },
    });
    expect(planned.status).toBe("ok");
    artist(recordedArtist).tags = null;
    const before = lidarr.requests.length;

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("stale_plan");
    expect(writesSince(before)).toEqual([]);
  });

  it("reads an empty list as no tags, and lets an edit of another field through without one", async () => {
    const { added, subject } = await setUp();
    artist(recordedArtist).tags = [];
    const tagged = await change({
      intent: "edit_media",
      mode: "apply",
      items: [subject.reference],
      changes: { tags: { add: [added] } },
    });
    expect(tagged.status).toBe("ok");
    const [put] = sent("PUT", `artist/${recordedArtist}`);
    expect(bodyOf(put).tags).toEqual([2]);

    artist(recordedArtist).tags = null;
    const edited = await change({
      intent: "edit_media",
      mode: "apply",
      items: [subject.reference],
      changes: { monitored: heldArtist().monitored !== true },
    });
    expect(edited.status).toBe("ok");
    const [, second, ...more] = sent("PUT", `artist/${recordedArtist}`);
    expect(more).toEqual([]);
    expect(bodyOf(second).tags).toBeNull();
  });

  it("sends no tag edit of an artist that is gone or cannot be read", async () => {
    const { added, subject } = await setUp();
    const before = lidarr.requests.length;
    for (const [status, code] of [
      [404, "stale_reference"],
      [500, "unexpected_response"],
    ] as const) {
      // An edit reads the artist twice: for its claim, and under it.
      lidarr.fail({
        method: "GET",
        route: `artist/${recordedArtist}`,
        status,
        body: {},
        times: 2,
      });
      const result = await change({
        intent: "edit_media",
        mode: "apply",
        items: [subject.reference],
        changes: { tags: { add: [added] } },
      });
      expect(outcome(result).items?.map((item) => item.error?.code)).toEqual([code]);
    }
    expect(writesSince(before)).toEqual([]);
  });
});

/**
 * Lidarr's library is asked for the record itself, so an id its lookup leaves
 * unreadable decides nothing: neither that the record is held nor that it is not.
 */
describe("a Lidarr add over the id its lookup reports", () => {
  /** Answers every lookup of one kind with a candidate, as recorded, one row for each id. */
  async function answerIds(
    kind: "artist" | "album",
    metadataId: string,
    ids: readonly unknown[],
    failure: { readonly status?: number; readonly times?: number } = {},
  ) {
    const field = kind === "artist" ? "foreignArtistId" : "foreignAlbumId";
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", `${kind}/lookup`)))
      .body as Record<string, unknown>[];
    const row = recorded.find((record) => record[field] === metadataId);
    lidarr.fail({
      method: "GET",
      route: `${kind}/lookup`,
      status: 200,
      body: ids.map((id) => ({ ...row, id })),
      ...failure,
    });
  }

  const kinds = [
    ["artist", newArtist],
    ["album", newAlbum],
  ] as const;

  it.each(kinds)("adds no %s when its lookup fails or answers no id", async (kind, metadataId) => {
    const args = await addArgs(metadataId, kind);
    for (const [id, status] of [
      ["7", 200],
      [1.5, 200],
      [undefined, 500],
    ] as const) {
      // An album add reads its candidate twice: for its claim, and under it.
      await answerIds(kind, metadataId, [id], { status, times: kind === "artist" ? 1 : 2 });
      expect(errorCode(await change(args)), String(id)).toBe("unexpected_response");
    }
    expect(writesSince(0)).toEqual([]);
  });

  it.each(kinds)("adds no %s its lookup answers in several rows", async (kind, metadataId) => {
    // Lidarr answers an identifier with one record or none.
    const args = await addArgs(metadataId, kind);
    for (const ids of [
      [undefined, undefined],
      [undefined, 77],
      [77, 77],
      [77, 78],
    ]) {
      await answerIds(kind, metadataId, ids, { times: kind === "artist" ? 1 : 2 });
      expect(errorCode(await change(args)), JSON.stringify(ids)).toBe("unexpected_response");
    }
    expect(writesSince(0)).toEqual([]);
  });

  it("adds no album whose rows name different artists", async () => {
    const args = await addArgs(newAlbum, "album");
    const row = (await recordedAlbumCandidates()).find(
      (record) => record.foreignAlbumId === newAlbum,
    );
    const artist = { ...(row?.artist as object), foreignArtistId: newArtist };
    const body = [row, { ...row, artist }];
    lidarr.fail({ method: "GET", route: "album/lookup", status: 200, body });
    expect(errorCode(await change(args))).toBe("unexpected_response");
    expect(writesSince(0)).toEqual([]);
  });

  it.each(kinds)("asks the library whether it holds an %s", async (kind, metadataId) => {
    for (const id of [undefined, null, -1, 0]) {
      const label = String(id);
      await lidarr.close();
      lidarr = await startLidarrInstance();
      context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
      const args = await addArgs(metadataId, kind);
      await answerIds(kind, metadataId, [id]);

      // The library's own answer, when it cannot be read, refuses the add.
      lidarr.fail({ method: "GET", route: kind, status: 500, body: {}, times: 1 });
      const unread = await change(args);
      expect(unread.status, label).toBe("error");
      expect(writesSince(0), label).toEqual([]);

      const added = await change(args);
      expect(added.status, label).toBe("ok");
      expect(sent("POST", kind), label).toHaveLength(1);

      const again = await change({ ...args, searchOnAdd: true });
      expect(errorCode(again), label).toBe("conflict");
      expect(sent("POST", kind), label).toHaveLength(1);
    }
  });
});

/** Lidarr gives every artist it holds a positive id, so any other names no record. */
describe("a Lidarr add under an artist whose library id is unusable", () => {
  it.each([
    ["zero", 0],
    ["negative", -1],
    ["missing", undefined],
    ["null", null],
    ["text", "7"],
    ["fractional", 1.5],
  ])("adds nothing where the library answers the artist under a %s id", async (_, id) => {
    await twoAlbumsOfOneNewArtist();
    expect((await change(await addArgs(newAlbum, "album"))).status).toBe("ok");
    const artist = heldBy(newAlbumArtist);
    lidarr.settle(Number(artist.id));
    const { id: _id, ...unmarked } = artist;
    lidarr.fail({ method: "GET", route: "artist/lookup", status: 200, body: [unmarked] });
    const adds = [await addArgs(otherNewAlbum, "album"), await addArgs(newAlbumArtist, "artist")];
    const before = lidarr.requests.length;

    // Beside it, answers that are no artist at all, or more than one.
    for (const body of [[{ ...artist, id }], null, {}, [null], [artist, artist]]) {
      lidarr.answerRead("artist", () => body);
      for (const args of adds) {
        const from = lidarr.requests.length;
        expect(errorCode(await change(args)), JSON.stringify(body)).toBe("unexpected_response");
        expect(lidarr.requests.slice(from).map(({ route }) => route)).toContain("artist");
      }
    }
    lidarr.fail({ method: "GET", route: "artist", status: 500, body: {} });
    for (const args of adds) {
      expect(errorCode(await change(args))).toBe("unexpected_response");
    }
    expect(writesSince(before)).toEqual([]);
  });
});
