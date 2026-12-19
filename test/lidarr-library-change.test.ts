import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TitleLocks, titleLockKey } from "../src/state/title-locks.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import { fixturePathFor, loadFixture } from "./support/fixtures.js";
import {
  type LidarrInstance,
  type LidarrRequest,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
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

let lidarr: LidarrInstance;
let context: ToolContext;

beforeEach(async () => {
  lidarr = await startLidarrInstance();
  context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
});

afterEach(async () => {
  await lidarr.close();
});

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
  readonly lidarr?: { readonly metadataProfile?: { reference: string } };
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
    const { metadataProfile } = await configuration();
    const artist = await artistRecord();
    const result = await change({
      intent: "edit_media",
      mode: "apply",
      items: [artist.reference],
      changes: { seriesType: "anime", metadataProfile },
    });
    expect(errorCode(result)).toBe("unsupported_capability");
    expect(lidarr.writes).toEqual([]);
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

describe("Lidarr deletions", () => {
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
    for (const route of [`album/${albumOne}`, `artist/${recordedArtist}`]) {
      lidarr.fail({ method: "GET", route, status: 503, body: { message: "x" }, times: 1 });
      const result = await change({
        intent: "delete_media",
        mode: "apply",
        items: [album.reference, artist.reference],
        deleteFiles: false,
        addImportListExclusion: true,
      });
      expect(result.status, route).toBe("error");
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

  it("deletes a track file from disk and reports it deleted only once the request succeeded", async () => {
    const [file] = await trackFiles();
    const planned = await change({ intent: "delete_file", mode: "plan", files: [file?.reference] });
    expect(disclosure(planned)).toContain("deleted from disk");

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(sent("DELETE", /^trackfile\/\d+$/u)).toHaveLength(1);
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
    const lost = await change({ intent: "delete_file", mode: "apply", files: [file?.reference] });
    lidarr.loseWriteAnswers(false);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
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
    lidarr.fail({
      method: "GET",
      route: `trackfile/${unread.id}`,
      status: 503,
      body: {},
      times: 2,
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
      "this exact mutation was already applied by this server; its existing receipt is returned and nothing was sent again",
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
    lidarr.fail({ method: "DELETE", route: /^trackfile\//u, status: 409, body: { message: "x" } });

    const refused = await change({
      intent: "delete_file",
      mode: "apply",
      files: [file?.reference],
    });

    expect(refused.applications[0]?.items?.[0]?.status).toBe("error");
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
    expect(outcome(unavailable).error?.code).toBe("unexpected_response");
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
          "this exact mutation was already applied by this server; its existing receipt is returned and nothing was sent again",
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
