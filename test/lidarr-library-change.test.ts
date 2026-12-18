import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createManualClock } from "../src/state/clock.js";
import { createWorkflowState } from "../src/state/workflow.js";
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
 * `arr_library_change` over a Lidarr that holds a library and changes it.
 *
 * Every write here reaches a loopback double, never a live instance, and every
 * reference is obtained the way a caller obtains one: from `arr_library_query`.
 * The double starts with the recorded Lidarr 3.1.6.5079 library and applies
 * the writes it accepts, so a test can assert both what was sent and what the
 * library holds afterwards.
 *
 * Four states no recorded instance held are built here from recorded records
 * and named where they are built: an artist whose add options are still
 * pending, two album candidates of one new artist, a rename preview that
 * proposes something, and a command record in each state.
 */

const changeTool = findToolDefinition("arr_library_change") as ToolDefinition;
const observeTool = findToolDefinition("arr_config_observe") as ToolDefinition;
const queryTool = findToolDefinition("arr_library_query") as ToolDefinition;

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
  readonly title?: string;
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

/** Two recorded album candidates made to name one new artist: an unobserved state. */
async function twoAlbumsOfOneNewArtist(): Promise<void> {
  const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
    .body as Record<string, unknown>[];
  const first = recorded.find((record) => record.foreignAlbumId === newAlbum);
  lidarr.replaceAlbumCandidates(
    recorded.map((record) =>
      record.foreignAlbumId === otherNewAlbum ? { ...record, artist: first?.artist } : record,
    ),
  );
}

/** The library's artist with this MusicBrainz id. */
function heldArtist(musicBrainzId: string): Record<string, unknown> {
  const artist = lidarr.artistByMusicBrainzId(musicBrainzId);
  if (artist === undefined) {
    throw new Error(`The library holds no artist ${musicBrainzId}`);
  }
  return artist;
}

describe("adding a Lidarr artist", () => {
  it("sends the lookup's artist with the caller's profiles, root folder, and add options", async () => {
    const result = await change(await addArgs(newArtist, "artist", { monitorNewItems: "new" }));

    expect(result.status, JSON.stringify(result.applications[0]?.error)).toBe("ok");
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
    expect(heldArtist(newArtist).addOptions).toBeDefined();
  });

  it("sends new-album monitoring none when the caller names none, and says so in the plan", async () => {
    const args = await addArgs(newArtist, "artist", { mode: "plan" });
    const planned = await change(args);
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/with album monitoring all and new-album monitoring none$/u),
      ]),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("POST", "artist")[0]).monitorNewItems).toBe("none");
  });

  it("plans an artist add with monitor none as adding an unmonitored artist", async () => {
    const args = await addArgs(newArtist, "artist", { monitor: "none", mode: "plan" });
    const planned = await change(args);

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
      // Each selection reads differently in the plan.
      expect(summaries(planned).join("\n"), monitor).toContain(`with album monitoring ${monitor}`);
    }
  });

  it("refuses a root folder that reports no path rather than sending its display name", async () => {
    // A root folder reference minted by configuration observation names it by
    // its id, so it still resolves once the folder stops reporting a path.
    const observed = await call(observeTool, { domain: "root_folders", applications: ["lidarr"] });
    const rootFolder = /cfg_[A-Za-z0-9_-]{8,64}/u.exec(JSON.stringify(observed.applications))?.[0];
    const folders = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "rootfolder")))
      .body as Record<string, unknown>[];
    // An unobserved state: the recorded root folder with its path taken off.
    lidarr.replaceConfiguration(
      "rootfolder",
      folders.map(({ path: _path, ...rest }) => rest),
    );

    const result = await change(await addArgs(newArtist, "artist", { rootFolder }));

    expect(errorCode(result)).toBe("unexpected_response");
    expect(sent("POST", "artist")).toEqual([]);
  });

  it("requires a metadata profile and sends nothing without one", async () => {
    const { metadataProfile: _omitted, ...args } = await addArgs(newArtist, "artist");
    const before = lidarr.requests.length;

    const result = await change(args);

    expect(errorCode(result)).toBe("invalid_input");
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses an artist the library already holds, as a duplicate", async () => {
    const held = String((lidarr.artists()[0] as { foreignArtistId: string }).foreignArtistId);
    const result = await change(await addArgs(held, "artist"));

    expect(errorCode(result)).toBe("conflict");
    expect(sent("POST", "artist")).toEqual([]);
  });

  it("refuses track-file metadata edits as an unsupported capability", async () => {
    const files = await view({ view: "track_files", artist: (await artistRecord()).reference });
    const before = lidarr.requests.length;
    const result = await change({
      intent: "update_file_metadata",
      mode: "apply",
      files: [files[0]?.reference],
      changes: { releaseGroup: "Example" },
    });

    expect(errorCode(result)).toBe("unsupported_capability");
    expect(lidarr.requests.slice(before)).toEqual([]);
  });
});

describe("adding a Lidarr album of a new artist", () => {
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

  it("plans the artist it adds, the exclusion removal, and the metadata re-read", async () => {
    const args = await addArgs(newAlbum, "album", { mode: "plan", monitorNewItems: "all" });
    const planned = await change(args);

    expect(planned.status).toBe("ok");
    const said = disclosure(planned);
    expect(said).toContain("add the album");
    expect(said).toMatch(/add its artist “[^”]+” to the library, monitored, with only/u);
    expect(said).toContain("new-album monitoring all");
    expect(said).toContain("remove any import-list exclusion");
    expect(said).toContain("re-reads");
    expect(said).toContain("metadata service");
    expect(sent("POST", "album")).toEqual([]);
    // The artist the plan names is fingerprinted beside the album.
    expect(planned.mutation?.readSet?.map((entry) => entry.key)).toEqual(
      expect.arrayContaining([`artist:${newAlbumArtist}`, expect.stringMatching(/^lookup:/u)]),
    );
  });

  it("refuses an album the library already holds, pointing at its monitoring", async () => {
    const held = String(lidarr.albums()[0]?.foreignAlbumId);
    lidarr.replaceAlbumCandidates([
      ...(
        (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup"))).body as Record<
          string,
          unknown
        >[]
      ).map((record, index) => (index === 1 ? { ...record, foreignAlbumId: held } : record)),
    ]);
    const result = await change(await addArgs(held, "album"));

    expect(errorCode(result)).toBe("conflict");
    expect(outcome(result).error?.remediation).toContain("set_monitoring");
    expect(sent("POST", "album")).toEqual([]);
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

/** One apply's hold on its claims: what it held, and when. */
interface Hold {
  readonly keys: readonly string[];
  readonly started: number;
  ended?: number;
}

/**
 * A context on the test's own state — the one its references were minted
 * into — whose title locks record every set of claims an apply takes, and
 * when it held them.
 */
function recordingContext(): { context: ToolContext; held: string[][]; holds: Hold[] } {
  const state = context.state;
  const held: string[][] = [];
  const holds: Hold[] = [];
  let tick = 0;
  const titleLocks = {
    ...state.titleLocks,
    run: state.titleLocks.run,
    runAll<TResult>(keys: readonly string[], action: () => Promise<TResult>) {
      held.push([...keys].sort());
      return state.titleLocks.runAll(keys, async () => {
        tick += 1;
        const hold: Hold = { keys: [...keys].sort(), started: tick };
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
    held,
    holds,
  };
}

describe("adding an album under an artist the library holds", () => {
  /** A recorded album candidate whose recorded artist the recorded library holds. */
  const heldArtistAlbum = "00000000-0000-4000-8000-000000000014";
  const heldArtistId = "00000000-0000-4000-8000-000000000016";

  it("sends the held artist exactly as read when its record names the artist the lookup does", async () => {
    const result = await change(await addArgs(heldArtistAlbum, "album"));

    expect(result.status).toBe("ok");
    expect(bodyOf(sent("POST", "album")[0]).artist).toEqual(heldArtist(heldArtistId));
  });

  it("refuses an album the artist holds under another spelling of its id", async () => {
    // An instance whose lookups match ids exactly, holding the recorded album
    // under a padded id, and a candidate for it nesting its held artist: an
    // unobserved state.
    lidarr.matchLookupsExactly(true);
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    const album = lidarr.albums().find((record) => record.id === albumOne);
    const id = String(album?.foreignAlbumId);
    lidarr.patchAlbum(albumOne, { foreignAlbumId: `  ${id.toUpperCase()} ` });
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === id ? { ...record, artist: { ...held } } : record,
      ),
    );

    const result = await change(await addArgs(id, "album"));

    expect(errorCode(result)).toBe("conflict");
    expect(outcome(result).error?.remediation).toContain("set_monitoring");
    expect(sent("POST", "album")).toEqual([]);
  });

  it("refuses an album held under another artist than the lookup now names", async () => {
    // An instance whose lookups match exactly, holding the recorded album 63
    // under the recorded artist, and a candidate for it — spelled padded —
    // nesting a new artist: an unobserved state.
    lidarr.matchLookupsExactly(true);
    const album = lidarr.albums().find((record) => record.id === albumOne);
    const id = String(album?.foreignAlbumId);
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    const newArtistOf = recorded.find((record) => record.foreignAlbumId === newAlbum)?.artist;
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === id
          ? { ...record, foreignAlbumId: ` ${id} `, artist: newArtistOf }
          : record,
      ),
    );

    const result = await change(await addArgs(id, "album"));

    expect(errorCode(result)).toBe("conflict");
    expect(outcome(result).error?.remediation).toContain("set_monitoring");
    expect(sent("POST", "album")).toEqual([]);
    expect(sent("POST", "artist")).toEqual([]);
  });

  it("refuses an add it cannot prove new because a held record names no MusicBrainz id", async () => {
    // A candidate nesting the held artist, beside held records whose ids are
    // missing or blank: unobserved states.
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum ? { ...record, artist: { ...held } } : record,
      ),
    );
    const albumAdd = await addArgs(newAlbum, "album");
    const artistAdd = await addArgs(newArtist, "artist");
    const other = lidarr.artists().find((record) => record.id === 1);
    const otherId = other?.foreignArtistId;
    const before = lidarr.requests.length;

    for (const foreignAlbumId of [undefined, "  "]) {
      lidarr.patchAlbum(albumTwo, { foreignAlbumId });
      const result = await change(albumAdd);
      expect(errorCode(result), `album ${String(foreignAlbumId)}`).toBe("unexpected_response");
    }
    lidarr.patchAlbum(albumTwo, { foreignAlbumId: "00000000-0000-4000-8000-000000000005" });

    // The library scan an artist add makes when the lookup calls it new.
    for (const foreignArtistId of [undefined, " "]) {
      if (other !== undefined) {
        other.foreignArtistId = foreignArtistId;
      }
      const result = await change(artistAdd);
      expect(errorCode(result), `artist ${String(foreignArtistId)}`).toBe("unexpected_response");
    }
    expect(writesSince(before)).toEqual([]);

    if (other !== undefined) {
      other.foreignArtistId = otherId;
    }
    expect((await change(albumAdd)).status).toBe("ok");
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

    // Every quality profile deleted since: the add never used one.
    lidarr.replaceConfiguration("qualityprofile", []);
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
  });

  it("applies the plan after a configuration it does not use is renamed", async () => {
    const planned = await change(await addArgs(heldArtistAlbum, "album", { mode: "plan" }));
    expect(planned.mutation?.readSet?.map((entry) => entry.key)).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^(rootFolder|qualityProfile|metadataProfile):/u),
      ]),
    );
    const profiles = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "qualityprofile")))
      .body as Record<string, unknown>[];
    lidarr.replaceConfiguration(
      "qualityprofile",
      profiles.map((profile) => ({ ...profile, name: `${String(profile.name)} renamed` })),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
  });

  it("refuses, sending nothing, when the held record names no artist id or another one", async () => {
    const args = await addArgs(heldArtistAlbum, "album");
    const held = heldArtist(heldArtistId);
    const cases = [
      {
        label: "missing",
        record: (({ foreignArtistId: _id, ...rest }) => rest)(held),
        code: "unexpected_response",
      },
      { label: "blank", record: { ...held, foreignArtistId: "  " }, code: "unexpected_response" },
      {
        label: "another artist",
        record: { ...held, foreignArtistId: newAlbumArtist },
        code: "conflict",
      },
      // The same id in another case is the same artist.
      {
        label: "case",
        record: { ...held, foreignArtistId: heldArtistId.toUpperCase() },
        code: undefined,
      },
    ];
    for (const { label, record, code } of cases) {
      const before = lidarr.requests.length;
      // The artist's own record as the instance answers it: an unobserved state,
      // the recorded record with its id taken off or replaced.
      lidarr.fail({
        method: "GET",
        route: `artist/${String(held.id)}`,
        status: 200,
        body: record,
        times: 1,
      });
      // Refusals are applied, so nothing being sent is shown on the write path;
      // the accepted case is only planned.
      const result = await change({ ...args, mode: code === undefined ? "plan" : "apply" });

      expect(errorCode(result), label).toBe(code);
      expect(writesSince(before), label).toEqual([]);
    }
  });
});

describe("adding a second album under an artist an earlier album add created", () => {
  it("refuses while the artist's add options are pending, whatever its refresh is doing", async () => {
    await twoAlbumsOfOneNewArtist();
    expect((await change(await addArgs(newAlbum, "album"))).status).toBe("ok");
    const artist = heldArtist(newAlbumArtist);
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
    const artistId = Number(heldArtist(newAlbumArtist).id);
    lidarr.settle(artistId);
    const before = structuredClone(heldArtist(newAlbumArtist));
    const first = lidarr.albums().find((album) => album.foreignAlbumId === newAlbum);

    const planned = await change(
      await addArgs(otherNewAlbum, "album", { mode: "plan", monitorNewItems: "all" }),
    );
    expect(disclosure(planned)).toMatch(
      /already in the library: “[^”]+” is added under it unchanged, and this add's root folder, profiles, tags, and new-album monitoring are not applied/u,
    );
    expect(disclosure(planned)).not.toContain("add its artist");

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
    expect(lidarr.artists().filter((artist) => artist.foreignArtistId === newAlbumArtist)).toEqual([
      before,
    ]);
    // The first album is untouched by the second add.
    expect(lidarr.albums().find((album) => album.foreignAlbumId === newAlbum)).toEqual(first);
  });

  it("refuses at apply a plan made while the artist was settled once its options are re-armed", async () => {
    await twoAlbumsOfOneNewArtist();
    expect((await change(await addArgs(newAlbum, "album"))).status).toBe("ok");
    const artistId = Number(heldArtist(newAlbumArtist).id);
    lidarr.settle(artistId);
    const planned = await change(await addArgs(otherNewAlbum, "album", { mode: "plan" }));
    expect(planned.status).toBe("ok");

    // The pending state is unobserved: a recorded artist with add options put back.
    lidarr.rearm(artistId);
    const before = lidarr.requests.length;
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(errorCode(applied)).toBe("conflict");
    expect(writesSince(before)).toEqual([]);
  });
});

describe("one writer per artist", () => {
  it("creates a new artist once when two adds of its albums overlap", async () => {
    await twoAlbumsOfOneNewArtist();
    const first = await addArgs(newAlbum, "album");
    const second = await addArgs(otherNewAlbum, "album");
    lidarr.delayWrites(40);

    const results = await Promise.all([change(first), change(second)]);

    expect(results.map((result) => result.status).sort()).toEqual(["error", "ok"]);
    const refused = results.find((result) => result.status === "error");
    expect(refused === undefined ? undefined : errorCode(refused)).toBe("conflict");
    expect(sent("POST", "album")).toHaveLength(1);
    expect(
      lidarr.artists().filter((artist) => artist.foreignArtistId === newAlbumArtist),
    ).toHaveLength(1);
  });

  it("answers two identical overlapping applies from one receipt, sending the add once", async () => {
    const args = await addArgs(newAlbum, "album");
    lidarr.delayWrites(40);

    const [first, second] = await Promise.all([change(args), change(args)]);

    expect(first.status).toBe("ok");
    expect(second.mutation?.receipt?.reference).toBe(first.mutation?.receipt?.reference);
    expect(outcome(second).warnings).toContain(
      "this exact mutation was already applied by this server; its existing receipt is returned and nothing was sent again",
    );
    expect(sent("POST", "album")).toHaveLength(1);
  });

  it("sends at most one create when an artist add overlaps an add of one of its albums", async () => {
    const artistAdd = await addArgs(newAlbumArtist, "artist");
    const albumAdd = await addArgs(newAlbum, "album");
    lidarr.delayWrites(40);

    const results = await Promise.all([change(artistAdd), change(albumAdd)]);

    const creates = [...sent("POST", "artist"), ...sent("POST", "album")];
    expect(creates).toHaveLength(1);
    expect(results.filter((result) => result.status === "ok")).toHaveLength(1);
    expect(
      lidarr.artists().filter((artist) => artist.foreignArtistId === newAlbumArtist),
    ).toHaveLength(1);
  });

  it("takes one claim for an artist whose id two writes spell in different case and spacing", async () => {
    // The recorded artist stored with its id upper-cased and padded, and an
    // album candidate naming the same artist in lower case: an unobserved
    // state, two spellings of one MusicBrainz id.
    const artist = await artistRecord();
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    const id = String(held?.foreignArtistId);
    if (held !== undefined) {
      held.foreignArtistId = `  ${id.toUpperCase()} `;
    }
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum
          ? { ...record, artist: { ...(record.artist as object), foreignArtistId: id } }
          : record,
      ),
    );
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
    expect(recording.held).toEqual([[`artist:${id}`], [`artist:${id}`]]);
    // One claim: the second hold began only once the first had ended.
    const [first, second] = [...recording.holds].sort((a, b) => a.started - b.started);
    expect(first?.ended).toBeDefined();
    expect(second?.started).toBeGreaterThan(first?.ended ?? Number.POSITIVE_INFINITY);
    // The add found the held artist under its other spelling and filed the
    // album under it, so the library still holds one artist by that id.
    expect(
      lidarr
        .artists()
        .filter((record) => String(record.foreignArtistId).trim().toLowerCase() === id),
    ).toHaveLength(1);
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({
      id: Number(recordedArtist),
    });
  });

  it("finds a held artist the lookup calls new under another spelling of its id", async () => {
    // An instance whose lookups match ids exactly, holding the artist under
    // an upper-cased, padded id that an album candidate spells in lower case:
    // an unobserved state.
    lidarr.matchLookupsExactly(true);
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    const id = String(held?.foreignArtistId);
    if (held !== undefined) {
      held.foreignArtistId = `  ${id.toUpperCase()} `;
    }
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum
          ? { ...record, artist: { ...(record.artist as object), foreignArtistId: id } }
          : record,
      ),
    );
    const addition = await addArgs(newAlbum, "album");

    // Still being added, the held artist refuses the add: it was not sent as new.
    lidarr.rearm(Number(recordedArtist));
    const refused = await change(addition);
    expect(errorCode(refused)).toBe("conflict");
    expect(sent("POST", "album")).toEqual([]);

    lidarr.settle(Number(recordedArtist));
    const added = await change(addition);
    expect(added.status).toBe("ok");
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({ id: Number(recordedArtist) });
    expect(
      lidarr
        .artists()
        .filter((record) => String(record.foreignArtistId).trim().toLowerCase() === id),
    ).toHaveLength(1);
  });

  it("refuses an artist add of an artist held under another spelling of its id", async () => {
    lidarr.matchLookupsExactly(true);
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    if (held !== undefined) {
      held.foreignArtistId = ` ${newArtist.toUpperCase()}`;
    }
    const result = await change(await addArgs(newArtist, "artist"));

    expect(errorCode(result)).toBe("conflict");
    expect(sent("POST", "artist")).toEqual([]);
  });

  /**
   * Two album candidates nesting the recorded artist, which the library
   * holds — an unobserved state built from recorded records — on a context
   * whose clock the test moves.
   */
  async function twoAlbumsOfTheHeldArtist() {
    const clock = createManualClock(Date.parse("2026-12-18T00:00:00.000Z"));
    context = createTestToolContext({
      environment: lidarrInstanceEnvironment(lidarr),
      state: createWorkflowState({ clock }),
    });
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum || record.foreignAlbumId === otherNewAlbum
          ? { ...record, artist: { ...held } }
          : record,
      ),
    );
    return {
      clock,
      first: await addArgs(newAlbum, "album"),
      second: await addArgs(otherNewAlbum, "album"),
    };
  }

  it("settles a lost add the instance did perform by reading it, and lets the next write proceed", async () => {
    const { first, second } = await twoAlbumsOfTheHeldArtist();
    lidarr.loseWriteAnswers(true);
    const lost = await change(first);
    lidarr.loseWriteAnswers(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

    // The next write to the artist reads that the album is there, settles the
    // first add from it, and proceeds; the first add is never sent again.
    const proceeded = await change(second);
    expect(proceeded.status).toBe("ok");
    expect(sent("POST", "album").map((request) => bodyOf(request).foreignAlbumId)).toEqual([
      newAlbum,
      otherNewAlbum,
    ]);

    // Its repeat is answered from the settled receipt, with what settled it.
    const repeated = await change(first);
    expect(repeated.mutation?.receipt).toEqual({
      reference: lost.mutation?.receipt?.reference,
      state: "succeeded",
    });
    expect(outcome(repeated).warnings.join("\n")).toMatch(
      /a later re-read found “[^”]+” in the library/u,
    );
    expect(sent("POST", "album")).toHaveLength(2);
  });

  it("settles a lost add on its own repeat by reading it, without sending it again", async () => {
    const { first } = await twoAlbumsOfTheHeldArtist();
    lidarr.loseWriteAnswers(true);
    const lost = await change(first);
    lidarr.loseWriteAnswers(false);

    const repeated = await change(first);
    expect(repeated.mutation?.receipt).toEqual({
      reference: lost.mutation?.receipt?.reference,
      state: "succeeded",
    });
    expect(sent("POST", "album")).toHaveLength(1);
  });

  it("refuses the next write while a lost add is absent but could still land, and settles it failed after", async () => {
    const { clock, first, second } = await twoAlbumsOfTheHeldArtist();
    // The request never reaches the library.
    lidarr.dropWrites(true);
    const lost = await change(first);
    lidarr.dropWrites(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    const posts = sent("POST", "album").length;

    const early = await change(second);
    expect(errorCode(early)).toBe("conflict");
    expect(outcome(early).error?.message).toContain("has not settled");
    expect(outcome(early).error?.remediation).toMatch(/^Retry after \d{4}-\d{2}-\d{2}T/u);
    expect(sent("POST", "album")).toHaveLength(posts);

    // Once it can no longer be landing, still absent, it settles failed and
    // the next write proceeds; nothing was re-sent for it.
    clock.advance(30_000 + 120_000);
    const later = await change(second);
    expect(later.status).toBe("ok");
    expect(
      sent("POST", "album")
        .slice(posts)
        .map((request) => bodyOf(request).foreignAlbumId),
    ).toEqual([otherNewAlbum]);
    const settled = context.state.applies.resolve(String(lost.mutation?.receipt?.reference));
    expect(settled.ok && settled.record.state).toBe("failed");
    expect(settled.ok && settled.record.evidence).toContain("found no");
  });

  /** A context on a clock the test moves, for the window a lost write can still land in. */
  function clockedContext() {
    const clock = createManualClock(Date.parse("2026-12-18T00:00:00.000Z"));
    context = createTestToolContext({
      environment: lidarrInstanceEnvironment(lidarr),
      state: createWorkflowState({ clock }),
    });
    return clock;
  }

  it("settles each lost record change on its own, and frees an artist only when its own requests settle", async () => {
    const clock = clockedContext();
    const artist = await artistRecord();
    const other = await artistRecord("1");
    // One artist's write lands with its answer lost, the other's never
    // reaches the instance: unobserved states.
    lidarr.loseWriteAnswers(new RegExp(`^artist/${recordedArtist}$`, "u"));
    lidarr.dropWrites(/^artist\/1$/u);
    const lost = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference, other.reference],
      monitored: false,
    });
    lidarr.loseWriteAnswers(false);
    lidarr.dropWrites(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    const receipt = String(lost.mutation?.receipt?.reference);

    // The artist whose write landed is settled on its own and free; the
    // receipt is not yet settled, because the other request is not.
    const free = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: true,
    });
    expect(free.status).toBe("ok");
    const pending = context.state.applies.resolve(receipt);
    expect(pending.ok && pending.record.state).toBe("outcome_unknown");

    // The other is still absent and could still land: held back.
    const held = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [other.reference],
      monitored: true,
    });
    expect(errorCode(held)).toBe("conflict");

    // Absent past the window, it settles failed; the receipt is a mix,
    // reported per item rather than as a blanket success.
    clock.advance(30_000 + 120_000);
    const after = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [other.reference],
      monitored: true,
    });
    expect(after.status).toBe("ok");
    const settled = context.state.applies.resolve(receipt);
    expect(settled.ok && settled.record.state).toBe("succeeded");
    expect(settled.ok && settled.record.items?.map((item) => item.status)).toEqual(["ok", "error"]);
  });

  it("settles a call that had an acknowledged write as succeeded even when its lost one failed", async () => {
    const clock = clockedContext();
    const artist = await artistRecord();
    const other = await artistRecord("1");
    // Artist 17's write is answered; artist 1's never reaches the instance.
    lidarr.dropWrites(/^artist\/1$/u);
    const lost = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference, other.reference],
      monitored: false,
    });
    lidarr.dropWrites(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

    clock.advance(30_000 + 120_000);
    const after = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [other.reference],
      monitored: true,
    });
    expect(after.status).toBe("ok");
    // Something took effect, so the receipt is not one a repeat may re-send.
    const settled = context.state.applies.resolve(String(lost.mutation?.receipt?.reference));
    expect(settled.ok && settled.record.state).toBe("succeeded");
    expect(settled.ok && settled.record.items?.map((item) => item.status)).toEqual(["ok", "error"]);
  });

  it("reports a lost deletion settled by reading exactly as a directly answered one", async () => {
    clockedContext();
    const album = await albumRecord(albumOne);
    const args = {
      intent: "delete_media",
      mode: "apply",
      items: [album.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    };
    lidarr.loseWriteAnswers(true);
    const lost = await change(args);
    lidarr.loseWriteAnswers(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

    const repeated = await change(args);
    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
    // The disclosure an answered deletion carries: the files are not confirmed.
    expect(repeated.applications[0]?.items).toEqual([
      {
        reference: album.reference,
        status: "ok",
        warnings: [
          "the record was removed; deletion of its files was requested and is unconfirmed",
        ],
      },
    ]);
  });

  it("keeps an artist held while any lost deletion under it is unsettled", async () => {
    const clock = clockedContext();
    const one = await albumRecord(albumOne);
    const two = await albumRecord(albumTwo);
    lidarr.loseWriteAnswers(new RegExp(`^album/${albumOne}$`, "u"));
    lidarr.dropWrites(new RegExp(`^album/${albumTwo}$`, "u"));
    const lost = await change({
      intent: "delete_media",
      mode: "apply",
      items: [one.reference, two.reference],
      deleteFiles: false,
      addImportListExclusion: true,
    });
    lidarr.loseWriteAnswers(false);
    lidarr.dropWrites(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    const artist = await artistRecord();

    // One deletion landed and one did not, both under one artist: it stays
    // held while the second could still land.
    const held = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: false,
    });
    expect(errorCode(held)).toBe("conflict");

    clock.advance(30_000 + 120_000);
    const after = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: false,
    });
    expect(after.status).toBe("ok");
    const settled = context.state.applies.resolve(String(lost.mutation?.receipt?.reference));
    expect(settled.ok && settled.record.state).toBe("succeeded");
    expect(settled.ok && settled.record.items?.map((item) => item.status)).toEqual(["ok", "error"]);
  });

  it("follows a lost move settled by reading through the job of the command it started", async () => {
    const artist = await artistRecord();
    const { rootFolder } = await configuration();
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    if (held !== undefined) {
      held.path = "/media/example/elsewhere/example-3";
    }
    const args = { intent: "move_media", mode: "apply", media: artist.reference, rootFolder };
    // The instance starts the command and the answer is lost.
    lidarr.loseWriteAnswers(/^command$/u);
    const lost = await change(args);
    lidarr.loseWriteAnswers(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(lost.mutation?.job).toBeUndefined();

    const repeated = await change(args);
    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
    const job = repeated.mutation?.job;
    expect(job).toMatch(/^job_/u);
    // The job is the command this move started, as an answered start's is.
    const read = await call(findToolDefinition("arr_job_get") as ToolDefinition, { job });
    expect(read.applications[0]?.data).toMatchObject({
      application: "lidarr",
      command: { name: "MoveArtist", upstreamId: "95001" },
    });
    expect(sent("POST", "command")).toHaveLength(1);
  });

  it("settles a lost move only by a command this dispatch started", async () => {
    const artist = await artistRecord();
    const { rootFolder } = await configuration();
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    if (held !== undefined) {
      held.path = "/media/example/elsewhere/example-3";
    }
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "command")))
      .body as Record<string, unknown>[];
    // Commands for the artist the instance already lists: one queued before
    // this move, and one since for another destination — unobserved states.
    lidarr.replaceCommands([
      {
        ...recorded[0],
        id: 91_001,
        name: "MoveArtist",
        queued: "2000-01-01T00:00:00Z",
        body: {
          artistId: Number(recordedArtist),
          sourcePath: "/media/example/elsewhere/example-3",
          destinationPath: "/media/example/example-1/example-2/example-3",
        },
      },
      {
        ...recorded[0],
        id: 91_002,
        name: "MoveArtist",
        queued: "2999-01-01T00:00:00Z",
        body: {
          artistId: Number(recordedArtist),
          sourcePath: "/media/example/elsewhere/example-3",
          destinationPath: "/media/example/other/example-3",
        },
      },
    ]);
    lidarr.dropWrites(/^command$/u);
    const lost = await change({
      intent: "move_media",
      mode: "apply",
      media: artist.reference,
      rootFolder,
    });
    lidarr.dropWrites(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

    // Neither listed command is this one, so the move is not taken as applied.
    const next = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: false,
    });
    expect(errorCode(next)).toBe("conflict");
  });

  it("settles a repeated lost write holding its artist's claim", async () => {
    clockedContext();
    const { first } = await twoAlbumsOfTheHeldArtist();
    lidarr.loseWriteAnswers(true);
    await change(first);
    lidarr.loseWriteAnswers(false);
    const recording = recordingContext();

    const repeated = await change(first, recording.context);

    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
    expect(recording.held.flat()).toContain(
      `artist:${String(
        lidarr.artists().find((record) => String(record.id) === recordedArtist)?.foreignArtistId,
      )
        .trim()
        .toLowerCase()}`,
    );
  });

  it("answers a repeat of a lost write still unsettled with when to retry", async () => {
    const { first } = await twoAlbumsOfTheHeldArtist();
    lidarr.dropWrites(true);
    await change(first);
    lidarr.dropWrites(false);
    const posts = sent("POST", "album").length;

    const repeated = await change(first);

    expect(errorCode(repeated)).toBe("conflict");
    expect(outcome(repeated).error?.remediation).toMatch(/^Retry after \d{4}-\d{2}-\d{2}T/u);
    expect(sent("POST", "album")).toHaveLength(posts);
  });

  it("holds back only the artist a lost request was sent for", async () => {
    const { clock } = await twoAlbumsOfTheHeldArtist();
    void clock;
    const artist = await artistRecord();
    const other = await artistRecord("1");
    // The other artist already matches, so nothing is sent for it.
    const held = lidarr.artists().find((record) => record.id === 1);
    if (held !== undefined) {
      held.monitored = false;
    }
    lidarr.dropWrites(true);
    const lost = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference, other.reference],
      monitored: false,
    });
    lidarr.dropWrites(false);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(sent("PUT", /^artist\//u).map((request) => request.route)).toEqual([
      `artist/${recordedArtist}`,
    ]);

    // The artist it sent nothing for is not held back.
    const free = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [other.reference],
      monitored: true,
    });
    expect(free.status).toBe("ok");
    const blocked = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [artist.reference],
      monitored: true,
    });
    expect(errorCode(blocked)).toBe("conflict");
  });

  it("runs an artist deletion and an album add of that artist one after the other", async () => {
    // A held artist that an album candidate names: an unobserved state built
    // from recorded records.
    const artist = await artistRecord();
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum ? { ...record, artist: { ...held } } : record,
      ),
    );
    const addition = await addArgs(newAlbum, "album");
    lidarr.delayWrites(40);

    const deleting = change({
      intent: "delete_media",
      mode: "apply",
      items: [artist.reference],
      deleteFiles: false,
      addImportListExclusion: false,
    });
    // The add starts once the deletion has reached the instance and holds the claim.
    while (sent("DELETE", /^artist\//u).length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const adding = change(addition);
    const [deleted, added] = await Promise.all([deleting, adding]);

    expect(deleted.status).toBe("ok");
    expect(added.status).toBe("ok");
    // The add read the artist after the deletion had removed it, so it sent the
    // artist as new rather than the record that was gone by the time it landed.
    const order = lidarr.writes.map((write) => `${write.method} ${write.route}`);
    expect(order).toEqual([`DELETE artist/${recordedArtist}`, "POST album"]);
    expect(bodyOf(sent("POST", "album")[0]).artist).toMatchObject({
      addOptions: { albumsToMonitor: [newAlbum] },
    });
  });
});

describe("an album add whose artist changes between the claim and the read", () => {
  /** The recorded candidate of `newAlbum`, nesting the artist of another recorded candidate. */
  async function versions(): Promise<readonly Record<string, unknown>[][]> {
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    const artistOf = (album: string) =>
      recorded.find((record) => record.foreignAlbumId === album)?.artist;
    // Each set names the album's artist differently: an unobserved state, a
    // metadata source whose answer moved between two reads.
    return [newAlbumArtist, otherNewAlbum, "00000000-0000-4000-8000-000000000011"].map(
      (source, index) =>
        recorded.map((record) =>
          record.foreignAlbumId === newAlbum && index > 0
            ? { ...record, artist: artistOf(source) }
            : record,
        ),
    );
  }

  it("takes the claim of the artist the read found, and adds under that one", async () => {
    const args = await addArgs(newAlbum, "album");
    const [first, second] = await versions();
    if (first === undefined || second === undefined) {
      throw new Error("Expected two versions");
    }
    lidarr.queueAlbumCandidates([first, second]);
    const recording = recordingContext();

    const result = await change(args, recording.context);

    expect(result.status).toBe("ok");
    const moved = String(
      (
        second.find((record) => record.foreignAlbumId === newAlbum)?.artist as {
          foreignArtistId: string;
        }
      ).foreignArtistId,
    );
    expect(recording.held).toEqual([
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
    expect(recording.held).toHaveLength(2);
    expect(writesSince(before)).toEqual([]);
  });
});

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

  it("refuses deletions, a move, renames, and a track-file deletion while the artist is pending", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const { rootFolder } = await configuration();
    const [file] = await view({ view: "track_files", artist: artist.reference });
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    if (held !== undefined) {
      held.path = "/media/example/elsewhere/example-3";
    }
    pending();
    const before = lidarr.requests.length;

    const attempts: Record<string, unknown>[] = [
      {
        intent: "delete_media",
        mode: "apply",
        items: [artist.reference],
        deleteFiles: false,
        addImportListExclusion: false,
      },
      {
        intent: "delete_media",
        mode: "apply",
        items: [album.reference],
        deleteFiles: false,
        addImportListExclusion: true,
      },
      { intent: "delete_file", mode: "apply", files: [file?.reference] },
      { intent: "move_media", mode: "apply", media: artist.reference, rootFolder },
      { intent: "rename", mode: "apply", media: artist.reference },
      { intent: "rename", mode: "apply", media: album.reference },
    ];
    for (const args of attempts) {
      const result = await change(args);
      const code = outcome(result).error?.code ?? result.applications[0]?.items?.[0]?.error?.code;
      expect(code, `${String(args.intent)} ${JSON.stringify(args.items ?? args.media)}`).toBe(
        "conflict",
      );
    }
    expect(writesSince(before)).toEqual([]);
    // Not even the rename preview is read for a pending artist.
    expect(sent("GET", "rename")).toEqual([]);

    lidarr.settle(Number(recordedArtist));
    const planned = await change({
      intent: "move_media",
      mode: "plan",
      media: artist.reference,
      rootFolder,
    });
    expect(planned.mutation?.readSet?.map((entry) => entry.key)).toContain(
      `settled:artist:${recordedArtist}`,
    );
    // Applied after the artist is pending again, the plan is refused.
    pending();
    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(errorCode(applied)).toBe("conflict");
    expect(writesSince(before)).toEqual([]);

    lidarr.settle(Number(recordedArtist));
    for (const args of attempts.slice(2)) {
      expect((await change(args)).status, String(args.intent)).toBe("ok");
    }
  });

  it("refuses to record a plan for any guarded write while the artist is pending", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const other = await artistRecord("1");
    const { qualityProfile, rootFolder } = await configuration();
    const [file] = await view({ view: "track_files", artist: artist.reference });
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
        items: [artist.reference],
        changes: { qualityProfile },
      },
      {
        intent: "delete_media",
        mode: "plan",
        items: [other.reference, artist.reference],
        deleteFiles: false,
        addImportListExclusion: false,
      },
      {
        intent: "delete_media",
        mode: "plan",
        items: [album.reference],
        deleteFiles: true,
        addImportListExclusion: false,
      },
      { intent: "delete_file", mode: "plan", files: [file?.reference] },
      { intent: "move_media", mode: "plan", media: artist.reference, rootFolder },
      { intent: "rename", mode: "plan", media: album.reference },
    ];
    for (const args of plans) {
      const result = await change(args);
      const label = `${String(args.intent)} ${JSON.stringify(args.items ?? args.media ?? args.files)}`;
      expect(errorCode(result), label).toBe("conflict");
      expect(result.mutation?.plan, label).toBeUndefined();
    }
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses a write to an artist whose record names no MusicBrainz id, and to its albums and files", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const [file] = await view({ view: "track_files", artist: artist.reference });
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    if (held === undefined) {
      throw new Error("Expected the recorded artist");
    }
    const before = lidarr.requests.length;

    // Absent, and blank: an unobserved state, a recorded artist with its id taken off.
    for (const foreignArtistId of [undefined, " "]) {
      if (foreignArtistId === undefined) {
        delete held.foreignArtistId;
      } else {
        held.foreignArtistId = foreignArtistId;
      }
      for (const args of [
        { intent: "set_monitoring", mode: "apply", items: [artist.reference], monitored: false },
        { intent: "set_monitoring", mode: "apply", items: [album.reference], monitored: false },
        {
          intent: "delete_media",
          mode: "apply",
          items: [album.reference],
          deleteFiles: false,
          addImportListExclusion: true,
        },
        { intent: "delete_file", mode: "plan", files: [file?.reference] },
        { intent: "rename", mode: "apply", media: artist.reference },
      ] as Record<string, unknown>[]) {
        const result = await change(args);
        expect(errorCode(result), `${String(args.intent)} ${String(foreignArtistId)}`).toBe(
          "unexpected_response",
        );
      }
    }
    expect(writesSince(before)).toEqual([]);
  });

  it("refuses at apply a monitoring plan made while the artist was settled", async () => {
    const artist = await artistRecord();
    const album = await albumRecord(albumOne, artist.reference);
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [album.reference],
      monitored: false,
    });
    expect(planned.status).toBe("ok");
    pending();
    const before = lidarr.requests.length;

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });

    expect(applied.status).toBe("error");
    expect(writesSince(before)).toEqual([]);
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
    expect(applied.status).toBe("partial");
    expect(applied.applications[0]?.items?.map((item) => item.status)).toEqual(["ok", "error"]);
    // One album did change, so the receipt is not one a repeat may re-send.
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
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

  it("records a request a re-read shows changed nothing as retryable, and a repeat sends it again", async () => {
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
    expect(first.mutation?.receipt?.state).toBe("failed");

    lidarr.monitorOnly(undefined);
    const second = await change(args);
    expect(second.status).toBe("ok");
    expect(sent("PUT", "album/monitor")).toHaveLength(2);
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

  it("reads each artist once to find the claims of a selection of its albums", async () => {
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
    // Once to find the claim, and once under it by the guard: never per album.
    expect(
      lidarr.requests
        .slice(before)
        .filter(
          (request) => request.method === "GET" && request.route === `artist/${recordedArtist}`,
        ),
    ).toHaveLength(2);
  });

  it("leaves a record that cannot be read while claims are found to the read that decides", async () => {
    const artist = await artistRecord();
    const one = await albumRecord(albumOne, artist.reference);
    const two = await albumRecord(albumTwo, artist.reference);

    // Failing once, the album is read again under the claim and changed.
    lidarr.fail({ method: "GET", route: `album/${albumOne}`, status: 503, body: {}, times: 1 });
    const recovered = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference],
      monitored: false,
    });
    expect(recovered.status).toBe("ok");

    // Failing throughout, only that album fails, and the other is changed.
    lidarr.fail({ method: "GET", route: `album/${albumTwo}`, status: 500, body: {} });
    lidarr.patchAlbum(albumOne, { monitored: true });
    const partial = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [one.reference, two.reference],
      monitored: false,
    });
    expect(partial.status).toBe("partial");
    expect(partial.applications[0]?.items?.map((item) => item.status)).toEqual(["ok", "error"]);
  });

  it("writes an artist's whole record and discloses the move job Lidarr queues for it", async () => {
    const artist = await artistRecord();
    const held = structuredClone(
      lidarr.artists().find((record) => String(record.id) === recordedArtist),
    );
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
    const held = structuredClone(
      lidarr.artists().find((record) => String(record.id) === recordedArtist),
    );
    const { qualityProfile, metadataProfile } = await configuration();

    const planned = await change({
      intent: "edit_media",
      mode: "plan",
      items: [artist.reference],
      changes: { qualityProfile, metadataProfile, monitorNewItems: "none" },
    });
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("new-item monitoring"),
        expect.stringContaining("queue the application's move job"),
      ]),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(bodyOf(sent("PUT", `artist/${recordedArtist}`)[0])).toEqual({
      ...held,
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

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    const [deletion] = sent("DELETE", `artist/${recordedArtist}`);
    expect(deletion?.query).toEqual({ deleteFiles: "true", addImportListExclusion: "false" });
    const item = applied.applications[0]?.items?.[0];
    expect(item?.warnings).toEqual([
      "the record was removed; deletion of its files was requested and is unconfirmed",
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
    expect(applied.applications[0]?.items?.[0]?.warnings).toEqual([]);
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

  it("reports the application's refusal to delete a track file rather than the file deleted", async () => {
    const [file] = await trackFiles();
    lidarr.fail({ method: "DELETE", route: /^trackfile\//u, status: 409, body: { message: "x" } });
    const applied = await change({
      intent: "delete_file",
      mode: "apply",
      files: [file?.reference],
    });

    expect(applied.applications[0]?.items?.[0]?.status).toBe("error");
    expect(applied.mutation?.receipt?.state).not.toBe("succeeded");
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

  it("moves an artist with MoveArtist and the paths the instance reports", async () => {
    const artist = await artistRecord();
    const { rootFolder } = await configuration();
    // The recorded artist already sits under the only root folder, so it is
    // moved from a folder elsewhere: an unobserved state.
    const held = lidarr.artists().find((record) => String(record.id) === recordedArtist);
    if (held !== undefined) {
      held.path = "/media/example/elsewhere/example-3";
    }

    const applied = await change({
      intent: "move_media",
      mode: "apply",
      media: artist.reference,
      rootFolder,
    });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.job).toMatch(/^job_/u);
    expect(bodyOf(sent("POST", "command")[0])).toEqual({
      name: "MoveArtist",
      artistId: Number(recordedArtist),
      sourcePath: "/media/example/elsewhere/example-3",
      destinationPath: "/media/example/example-1/example-2/example-3",
    });
  });
});

describe("the Lidarr plan-and-apply matrix", () => {
  it("keeps a plan valid when the source respells an id it names", async () => {
    const planned = await change(await addArgs(newAlbum, "album", { mode: "plan" }));
    expect(planned.status).toBe("ok");
    // The same album and artist, written padded and upper-cased: an
    // unobserved state.
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum
          ? {
              ...record,
              foreignAlbumId: ` ${newAlbum.toUpperCase()} `,
              artist: {
                ...(record.artist as object),
                foreignArtistId: ` ${newAlbumArtist.toUpperCase()} `,
              },
            }
          : record,
      ),
    );

    const applied = await change({ mode: "apply", plan: planned.mutation?.plan });
    expect(applied.status).toBe("ok");
  });

  it("refuses a plan whose disclosed artist has since become a different one", async () => {
    const planned = await change(await addArgs(newAlbum, "album", { mode: "plan" }));
    const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
      .body as Record<string, unknown>[];
    lidarr.replaceAlbumCandidates(
      recorded.map((record) =>
        record.foreignAlbumId === newAlbum
          ? { ...record, artist: { ...(record.artist as object), artistName: "Example Renamed" } }
          : record,
      ),
    );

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
      "this exact mutation was already applied by this server; its existing receipt is returned and nothing was sent again",
    );
    expect(sent("POST", "album")).toHaveLength(1);
  });

  it("leaves an add whose answer was lost reconcilable rather than succeeded", async () => {
    const args = await addArgs(newArtist, "artist");
    lidarr.loseWriteAnswers(true);
    const lost = await change(args);
    lidarr.loseWriteAnswers(false);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    const repeated = await change(args);
    expect(repeated.mutation?.receipt?.reference).toBe(lost.mutation?.receipt?.reference);
    expect(sent("POST", "artist")).toHaveLength(1);
  });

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
