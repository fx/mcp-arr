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
 * The states no recorded instance held — an artist whose add options are
 * still pending, a record changed behind a caller's back, an answer that was
 * lost — are built here from recorded records and named where they are built.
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
});

describe("the Lidarr record writes this change does not serve", () => {
  it("refuses a deletion, a track-file deletion, a rename, and a move, sending nothing", async () => {
    const artist = await artistRecord();
    const { rootFolder } = await configuration();
    const [file] = await view({ view: "track_files", artist: artist.reference });
    const before = lidarr.requests.length;

    for (const args of [
      {
        intent: "delete_media",
        mode: "apply",
        items: [artist.reference],
        deleteFiles: false,
        addImportListExclusion: false,
      },
      { intent: "delete_file", mode: "apply", files: [file?.reference] },
      { intent: "rename", mode: "apply", media: artist.reference },
      { intent: "move_media", mode: "apply", media: artist.reference, rootFolder },
    ] as Record<string, unknown>[]) {
      expect(errorCode(await change(args)), String(args.intent)).toBe("unsupported_capability");
    }
    expect(writesSince(before)).toEqual([]);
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
