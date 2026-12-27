import { beforeAll, describe, expect, it } from "vitest";
import { profileFor, readQueueForMedia } from "../src/adapters/activity/media.js";
import {
  type AlbumGroupRequest,
  type AlbumMemberRequest,
  submitAlbumImport,
  validateAlbumImport,
} from "../src/adapters/import/albums.js";
import {
  fileIdentity,
  importFileFields,
  maxAlbumGroupMembers,
  scanTrackedDownload,
} from "../src/adapters/import/candidates.js";
import { submitManualImport } from "../src/adapters/import/execute.js";
import { defaultScanLimit } from "../src/adapters/library/paging.js";
import { describeApplication } from "../src/applications.js";
import type { FetchLike } from "../src/http/client.js";
import { withheldTextMarker } from "../src/http/secrets.js";
import { createManualClock } from "../src/state/clock.js";
import { createDownloadClaims } from "../src/state/download-claims.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { toolErrorPolicy } from "../src/tools/errors.js";
import {
  type Download,
  downloadConflict,
  downloadReasons,
  type FileHold,
  finishFileChecks,
  groupDownloads,
  rememberFileHold,
  reserveAlbumRemoval,
  uncertainCommandWindowMs,
} from "../src/tools/media/downloads.js";
import { fixTitle } from "../src/tools/media/fix.js";
import { removeTitle } from "../src/tools/media/remove.js";
import { readStatus } from "../src/tools/media/status.js";
import type { ToolResult } from "../src/tools/results.js";
import type { ActivityViewResult } from "../src/tools/schemas/activity-results.js";
import type { LibraryViewResult } from "../src/tools/schemas/library-results.js";
import { metadataFailedRemediation, unknownOutcomeAdvice } from "../src/tools/unknown-outcome.js";
import { fixtureBody } from "./support/library.js";
import { noMediaDefaults } from "./support/media.js";
import {
  createTestToolContext,
  jsonResponse,
  lidarrEnvironment,
  loadStatusFixtures,
} from "./support/tool-context.js";

/**
 * Lidarr's manual-import inspection through `arr_import_inspect`.
 *
 * Lidarr judges and imports an album as one group, adds the album's tracks
 * already in the library to a scan as context rows, and defaults its scan's
 * `replaceExistingFiles` to the value that would delete every existing file
 * of the album. So inspection here is about the album group: every scan sends
 * the replace flag explicitly false, candidates are presented one group per
 * album with each one's release, a group naming two releases is marked mixed,
 * and context rows are shown under their album and never as candidates.
 *
 * Reprocessing and importing stay refused for Lidarr: both are later changes.
 *
 * The artist and album references are obtained the way a caller obtains them,
 * from the recorded library reads. The recorded scan holds one download of one
 * album, every file of it rejected, and no context row, and is inspected as
 * recorded. Every other state — partial albums, mixed releases, two albums in
 * one download, a row naming no artist — is inline rows shaped like the
 * recorded ones, answered by a stub that records every request; nothing here
 * reaches a live instance.
 */

const library = findToolDefinition("arr_library_query") as ToolDefinition;
const activity = findToolDefinition("arr_activity_query") as ToolDefinition;
const inspect = findToolDefinition("arr_import_inspect") as ToolDefinition;
const execute = findToolDefinition("arr_import_execute") as ToolDefinition;
const resolve = findToolDefinition("arr_queue_resolve") as ToolDefinition;

type Row = Record<string, unknown>;

let statuses: Awaited<ReturnType<typeof loadStatusFixtures>>;
let artists: readonly Row[];
let albums: readonly Row[];
let recorded: readonly Row[];

beforeAll(async () => {
  statuses = await loadStatusFixtures();
  artists = await fixtureBody<readonly Row[]>("lidarr", "artist");
  albums = await fixtureBody<readonly Row[]>("lidarr", "album");
  recorded = await fixtureBody<readonly Row[]>("lidarr", "manualimport");
});

/** The recorded artist and one of its recorded albums. */
const artistId = 17;
const albumId = 64;

/** The file a source holds for one track, as a Lidarr manual-import row. */
function row(
  track: number,
  options: {
    readonly download?: string;
    readonly release?: number;
    readonly album?: number;
    readonly context?: boolean;
    readonly tracks?: readonly number[];
  } = {},
): Row {
  const download = options.download ?? "example-download-1";
  const held = options.context === true;
  return {
    id: 800_100 + track,
    path: `/media/example/${held ? "example-artist" : download}/example-${String(track)}.flac`,
    name: `example-${String(track)}.flac`,
    size: 1_000 * track,
    artist: { id: artistId },
    album: { id: options.album ?? albumId },
    albumReleaseId: options.release ?? 105,
    tracks: (options.tracks ?? [1070 + track]).map((id) => ({ id })),
    quality: {
      quality: { id: 6, name: "FLAC" },
      revision: { version: 1, real: 0, isRepack: false },
    },
    downloadId: held ? null : download,
    rejections: [],
    additionalFile: held,
    replaceExistingFiles: false,
    disableReleaseSwitching: false,
  };
}

interface Stub {
  readonly context: ToolContext;
  /** Every request the stub received, as `METHOD route?query`. */
  readonly requests: string[];
  /** The query of every scan. */
  readonly scans: Record<string, string>[];
  /** Every reprocess body, in order. */
  readonly reprocessed: Row[][];
  /** Every command body, in order. */
  readonly commands: Row[];
}

interface StubOptions {
  /** The tracks of the album the library already holds a file for. */
  readonly held?: readonly number[];
  /** The free bytes of the one reported mount. */
  readonly free?: number;
  /** The artist's folder, where not the recorded one. */
  readonly artistPath?: string | null;
  /** Mounts reported beside that one. */
  readonly mounts?: readonly Row[];
  /** What a reprocess answers, where it is not each sent row re-decided. */
  readonly answer?: (sent: readonly Row[]) => readonly Row[] | undefined;
  /** The track file each held track is backed by, where not one of its own. */
  readonly trackFiles?: Readonly<Record<number, number>>;
  /** A track's `hasFile`, where not whether it is held. */
  readonly hasFile?: (track: number) => unknown;
  /** The ordinal of a reprocess that fails, from 1. */
  readonly failReprocess?: number;
  readonly onValidation?: () => Promise<void>;
  readonly recordDelete?: () => Promise<Response>;
  readonly onCommand?: () => Promise<void>;
  readonly onReprocess?: () => Promise<void>;
  readonly commandId?: number;
  readonly onDelete?: () => Promise<void>;
  readonly loseDelete?: boolean;
  readonly deleteStatus?: number;
  readonly unreadableDelete?: boolean;
  readonly commandList?: () => readonly Row[];
  readonly albumIdentity?: () => Row;
  /** How the command is answered: accepted, refused, unreadable, lost, or by a failing metadata source. */
  readonly command?:
    | "accepted"
    | "failed"
    | "metadataFailed"
    | "unreadable"
    | "lost"
    | "routeMissing";
  /** The accepted command's message, where not one naming its folder's path. */
  readonly commandMessage?: string;
  /** The queue the instance lists, where not the shared one. */
  readonly queue?: readonly Row[];
  readonly queueTotal?: () => number;
  /** The release the album has selected, where not 105. */
  readonly selectedRelease?: number;
  /** Each release's `monitored`, where not whether it is the selected one. */
  readonly monitored?: Readonly<Record<number, unknown>>;
  /** The releases the album lists, where not 105 and 106. */
  readonly releases?: readonly number[] | null;
  /** Tracks a release's track read leaves out. */
  readonly unlisted?: readonly number[];
}

/** The tracks of each release of the album: 105's are 1071 on, 106's 1171 on, and so on. */
function releaseTracks(release: number): readonly number[] {
  return Array.from({ length: 10 }, (_, index) => 1071 + (release - 105) * 100 + index);
}

/**
 * Lidarr's reprocess, re-deciding each sent row against the scan that holds its
 * file: the artist, album, release, quality, and release group it was sent, the
 * tracks Lidarr identifies the file as — its scan's, whatever was sent — and no
 * rejection; then the album's tracks already in the library, as context rows.
 */
function redecide(scan: readonly Row[], sent: readonly Row[]): readonly Row[] {
  return [
    ...sent.map((element) => ({
      ...scan.find((candidate) => candidate.path === element.path),
      path: element.path,
      artist: { id: element.artistId },
      album: { id: element.albumId },
      albumReleaseId: element.albumReleaseId,
      quality: element.quality,
      releaseGroup: element.releaseGroup,
      rejections: [],
      additionalFile: false,
    })),
    ...scan.filter((candidate) => candidate.additionalFile === true),
  ];
}

/** One download's queue row per album it covers, and one row naming no artist. */
const queueRows = [
  { id: 501, artistId, albumId, downloadId: "example-download-1" },
  { id: 502, artistId: undefined, albumId: undefined, downloadId: "example-download-2" },
  // The download the recorded scan was captured from: one album of artist 7.
  { id: 503, artistId: 7, albumId: 32, downloadId: "example-download-1" },
  // A second download of the first album, and the first download's other album.
  { id: 504, artistId, albumId, downloadId: "example-download-2" },
  { id: 505, artistId, albumId: 65, downloadId: "example-download-1" },
].map((entry) => ({
  ...entry,
  outputPath: `/media/example/${entry.downloadId}`,
  status: "completed",
  trackedDownloadStatus: "warning",
  trackedDownloadState: "importBlocked",
  title: `Example Title ${String(entry.id)}`,
  protocol: "UsenetDownloadProtocol",
}));

function stub(
  scan: (query: URLSearchParams) => readonly Row[],
  state: WorkflowState = createWorkflowState(),
  options: StubOptions = {},
): Stub {
  const requests: string[] = [];
  const scans: Record<string, string>[] = [];
  const reprocessed: Row[][] = [];
  const commands: Row[] = [];
  const prefix = `${describeApplication("lidarr").apiBasePath}/`;
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const route = url.pathname.slice(url.pathname.indexOf(prefix) + prefix.length);
    const query = url.searchParams;
    requests.push(`${String(init.method)} ${route}${url.search}`);
    if (init.method === "POST" && route === "manualimport") {
      const sent = JSON.parse(String(init.body)) as Row[];
      reprocessed.push(sent);
      await options.onReprocess?.();
      if (reprocessed.length === options.failReprocess) {
        return jsonResponse({ message: "the instance failed" }, 500);
      }
      return jsonResponse(
        options.answer?.(sent) ?? redecide(scan(new URLSearchParams()), sent),
        202,
      );
    }
    if (init.method === "POST" && route === "command") {
      commands.push(JSON.parse(String(init.body)) as Row);
      const id = options.commandId ?? 76 + commands.length;
      await options.onCommand?.();
      switch (options.command ?? "accepted") {
        case "routeMissing":
          return jsonResponse({ message: "not found" }, 404);
        case "failed":
          return jsonResponse({ message: "the instance failed" }, 500);
        case "metadataFailed":
          return jsonResponse(
            { message: "Unable to communicate with LidarrAPI. example", description: "example" },
            503,
          );
        case "unreadable":
          return new Response("not json", { status: 201 });
        case "lost":
          throw new TypeError("the connection was reset");
        default:
          return jsonResponse(
            {
              id,
              name: "ManualImport",
              status: "queued",
              message: options.commandMessage ?? "importing /media/example/example-download-1",
            },
            201,
          );
      }
    }
    if (init.method === "DELETE" && route.startsWith("queue/")) {
      await options.onDelete?.();
      if (options.loseDelete) throw new TypeError("the connection was reset");
      if (options.unreadableDelete) return new Response("{", { status: 200 });
      return jsonResponse({}, options.deleteStatus);
    }
    if (
      init.method === "DELETE" &&
      ["artist/17", "artist/18", "album/64", "album/65"].includes(route) &&
      options.recordDelete
    ) {
      return options.recordDelete();
    }
    if (init.method !== "GET") {
      return jsonResponse({ message: "not found" }, 404);
    }
    switch (route) {
      case "command":
        return jsonResponse(options.commandList?.() ?? []);
      case "command/77":
      case "command/78": {
        const current = options.commandList?.()[route === "command/77" ? 0 : 1];
        return current === undefined ? jsonResponse({}, 404) : jsonResponse(current);
      }
      case "system/status":
        return jsonResponse(statuses.get("lidarr")?.body);
      case "artist":
        return jsonResponse(artists);
      case "artist/18":
        return jsonResponse(artists.find((artist) => artist.id === 18));
      case `artist/${String(artistId)}`:
        return jsonResponse({
          ...artists.find((artist) => artist.id === artistId),
          ...(options.artistPath === undefined ? {} : { path: options.artistPath }),
        });
      case "album":
        await options.onValidation?.();
        return jsonResponse(albums);
      case "album/65":
        return jsonResponse({ id: 65, artistId, releases: [{ id: 205, monitored: true }] });
      case `album/${String(albumId)}`:
        return jsonResponse({
          ...(options.recordDelete && albums.find((record) => record.id === albumId)),
          id: albumId,
          artistId,
          ...options.albumIdentity?.(),
          releases: (options.releases === undefined ? [105, 106] : options.releases)?.map((id) => ({
            id,
            monitored:
              options.monitored === undefined
                ? id === (options.selectedRelease ?? 105)
                : options.monitored[id],
          })),
        });
      case "trackfile":
        return jsonResponse([]);
      case "track":
        return jsonResponse(
          releaseTracks(Number(query.get("albumReleaseId") ?? options.selectedRelease ?? 105))
            .filter((id) => !(options.unlisted ?? []).includes(id))
            .map((id) => {
              const held = (options.held ?? []).includes(id);
              return {
                id,
                albumId: query.get("albumReleaseId") === "205" ? 65 : albumId,
                hasFile: options.hasFile === undefined ? held : options.hasFile(id),
                trackFileId: held ? (options.trackFiles?.[id] ?? 5_000 + id) : 0,
              };
            }),
        );
      case "diskspace":
        return jsonResponse([
          { path: "/media/example", freeSpace: options.free ?? 1e12, totalSpace: 2e12 },
          ...(options.mounts ?? []),
        ]);
      case "qualitydefinition":
        return jsonResponse([
          { id: 1, quality: { id: 6, name: "FLAC" } },
          { id: 2, quality: { id: 4, name: "MP3-320" } },
        ]);
      case "queue":
        return jsonResponse({
          page: 1,
          pageSize: 5_000,
          totalRecords: options.queueTotal?.() ?? (options.queue ?? queueRows).length,
          records: options.queue ?? queueRows,
        });
      case "queue/details":
        return jsonResponse(
          (options.queue ?? queueRows).filter(
            (entry) => String(entry.artistId) === query.get("artistId"),
          ),
        );
      case "manualimport":
        await options.onValidation?.();
        scans.push(Object.fromEntries(query));
        return jsonResponse(scan(query));
      default:
        return jsonResponse({ message: "not found" }, 404);
    }
  };
  return {
    context: createTestToolContext({ environment: lidarrEnvironment, fetch, state }),
    requests,
    scans,
    reprocessed,
    commands,
  };
}

/** Scans by download, and an artist's folder by its library context. */
function byDownload(sources: Readonly<Record<string, readonly Row[]>>) {
  return (query: URLSearchParams): readonly Row[] =>
    query.size === 0
      ? Object.values(sources).flat()
      : (sources[query.get("downloadId") ?? "library"] ?? []);
}

async function call(
  definition: ToolDefinition,
  context: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult<unknown>> {
  // An import names no application: its candidates' references do.
  const scoped =
    definition === execute || definition === resolve || definition.name === "arr_job_get"
      ? args
      : { ...args, applications: ["lidarr"] };
  const parsed = definition.inputSchema.safeParse(scoped);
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

interface Identity {
  readonly reference: string;
  readonly kind: string;
  readonly id: string;
}

interface Inspection {
  readonly candidates: readonly {
    readonly reference: string;
    readonly fileName?: string;
    readonly media?: Identity;
    readonly album?: Identity;
    readonly release?: string;
    readonly tracks?: readonly string[];
    readonly decision: {
      readonly importable: boolean;
      readonly rejections: readonly { readonly reason: string }[];
    };
  }[];
  readonly albums?: readonly {
    readonly album?: Identity;
    readonly media?: Identity;
    readonly releases: readonly string[];
    readonly mixed: boolean;
    readonly members: number;
    readonly candidates: readonly string[];
    readonly context: readonly {
      readonly fileName?: string;
      readonly release?: string;
      readonly tracks?: readonly string[];
    }[];
  }[];
}

function inspection(result: ToolResult<unknown>): Inspection {
  const outcome = onlyOutcome(result);
  if (outcome.status !== "ok") {
    throw new Error(`lidarr did not succeed: ${outcome.error?.code ?? "unknown"}`);
  }
  return outcome.data as Inspection;
}

async function queueReference(context: ToolContext, queueItemId: number): Promise<string> {
  const queue = onlyOutcome(await call(activity, context, { view: "queue" }))
    .data as ActivityViewResult;
  const found =
    queue.view === "queue"
      ? queue.items.find((item) => item.id === String(queueItemId))
      : undefined;
  if (found === undefined) {
    throw new Error(`Expected queue row ${String(queueItemId)}`);
  }
  return found.reference;
}

async function libraryReference(
  context: ToolContext,
  args: Record<string, unknown>,
  id: number,
): Promise<string> {
  const outcome = onlyOutcome(await call(library, context, args));
  const data = outcome.data as LibraryViewResult;
  const items: readonly { readonly id?: string; readonly reference?: string }[] =
    data.view === "artists" || data.view === "albums" ? data.items : [];
  const found = items.find((item) => item.id === String(id));
  if (found?.reference === undefined) {
    throw new Error(`Expected record ${String(id)}`);
  }
  return found.reference;
}

async function inspectDownload(target: Stub, queueItemId: number, pageSize?: number) {
  return inspection(
    await call(inspect, target.context, {
      source: "queue_item",
      queue: await queueReference(target.context, queueItemId),
      ...(pageSize === undefined ? {} : { pageSize }),
    }),
  );
}

/** The hint of an album that no tool of this server can import. */
const importByHand = "Someone has to import this album in the application itself.";

describe("Lidarr import inspection", () => {
  it("inspects a download of several queue rows by the reference its routing was refused for", async () => {
    // Rows 501, 503, and 505 are one download.
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }));
    const reference = await queueReference(target.context, 501);
    const before = target.requests.length;
    const refused = onlyOutcome(
      await call(resolve, target.context, {
        intent: "route_to_manual_import",
        mode: "apply",
        items: [reference],
      }),
    ).items?.[0]?.error;
    const served = target.requests.slice(before);
    expect(served.filter((request) => request.startsWith("GET queue?"))).toHaveLength(1);
    expect(refused?.code).toBe("conflict");
    expect(refused?.message).toContain("spans several queue items");
    expect(refused?.remediation).toBe(
      "Inspect this download with arr_import_inspect, source queue_item, using the same queue reference.",
    );
    expect(refused?.recoverable).toBe(true);

    const inspected = inspection(
      await call(inspect, target.context, { source: "queue_item", queue: reference }),
    );
    expect(inspected.candidates.map((candidate) => candidate.fileName)).toEqual([
      "example-1.flac",
      "example-2.flac",
    ]);
  });

  it("inspects the recorded download as one album group, every candidate naming its release", async () => {
    const target = stub(() => recorded);
    const result = await inspectDownload(target, 503);

    expect(target.scans[0]).toMatchObject({
      downloadId: "example-download-1",
      replaceExistingFiles: "false",
      filterExistingFiles: "false",
    });
    expect(result.candidates).toHaveLength(recorded.length);
    for (const candidate of result.candidates) {
      expect(candidate).toMatchObject({
        media: { kind: "artist", id: "7" },
        album: { kind: "album", id: "32" },
        release: "105",
        decision: { importable: false },
      });
    }
    // A row Lidarr matched to no track names none, rather than an empty list.
    expect(result.candidates.filter((candidate) => candidate.tracks === undefined)).toHaveLength(
      recorded.filter((entry) => !Array.isArray(entry.tracks) || entry.tracks.length === 0).length,
    );
    expect(result.albums).toEqual([
      expect.objectContaining({
        album: expect.objectContaining({ kind: "album", id: "32" }),
        media: expect.objectContaining({ kind: "artist", id: "7" }),
        releases: ["105"],
        mixed: false,
        members: recorded.length,
        context: [],
      }),
    ]);
    expect(JSON.stringify(result)).not.toMatch(/\/media\/example|example-download/u);
  });

  it("hides its scan's folder path, folder name, and download id in rejections", async () => {
    const reasons = [
      ["Not found in /downloads/Example Album today", "Not found in [redacted] today"],
      ["No files in Example Album today", "No files in [redacted] today"],
      ["Unknown download exdl-204 today", "Unknown download [redacted] today"],
    ] as const;
    const rejected = {
      ...row(1, { download: "exdl-204" }),
      rejections: reasons.map(([reason]) => ({ reason, type: "permanent" })),
    };
    const target = stub(() => [rejected], createWorkflowState(), {
      queue: queueRows
        .filter(({ id }) => id === 501)
        .map((entry) => ({
          ...entry,
          downloadId: "exdl-204",
          outputPath: "/downloads/Example Album",
        })),
    });
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    expect(candidate?.decision.rejections.map(({ reason }) => reason)).toEqual(
      reasons.map(([, published]) => published),
    );
  });

  it("hides an identifier that crosses the length limit whole in rejections", async () => {
    const before = "Example ".repeat(36);
    const rejected = {
      ...row(1),
      rejections: [{ reason: `${before}${"a1b2c3d4".repeat(5)}`, type: "permanent" }],
    };
    const [candidate] = (
      await inspectDownload(
        stub(() => [rejected]),
        501,
      )
    ).candidates;
    expect(candidate?.decision.rejections).toMatchObject([{ reason: `${before}[redacted i…` }]);
  });

  it("inspects a download as one album group, never asking for the destructive replace default", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2), row(3)] }));
    const result = await inspectDownload(target, 501);

    expect(target.scans).toEqual([
      {
        folder: "/media/example/example-download-1",
        downloadId: "example-download-1",
        filterExistingFiles: "false",
        replaceExistingFiles: "false",
      },
    ]);
    expect(result.candidates.map((candidate) => candidate.tracks)).toEqual([
      ["1071"],
      ["1072"],
      ["1073"],
    ]);
    for (const candidate of result.candidates) {
      expect(candidate).toMatchObject({
        media: { kind: "artist", id: String(artistId) },
        album: { kind: "album", id: String(albumId) },
        release: "105",
        decision: { importable: true },
      });
    }
    // One reference per identity, however many candidates name it.
    expect(new Set(result.candidates.map((candidate) => candidate.album?.reference)).size).toBe(1);
    expect(result.albums).toEqual([
      {
        album: expect.objectContaining({ kind: "album", id: String(albumId) }),
        media: expect.objectContaining({ kind: "artist", id: String(artistId) }),
        releases: ["105"],
        mixed: false,
        members: 3,
        candidates: result.candidates.map((candidate) => candidate.reference),
        context: [],
      },
    ]);
    // Neither the download's folder nor its id leaves the adapter.
    expect(JSON.stringify(result)).not.toMatch(/\/media\/example|example-download/u);
  });

  it("scans an artist's library context by the folder the library holds, never a caller path", async () => {
    const target = stub(byDownload({ library: [row(1, { download: "example-artist" })] }));
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const result = inspection(
      await call(inspect, target.context, { source: "library_context", media: artist }),
    );

    expect(result.candidates).toHaveLength(1);
    expect(target.scans).toEqual([
      {
        folder: artists.find((record) => record.id === artistId)?.path,
        artistId: String(artistId),
        filterExistingFiles: "false",
        replaceExistingFiles: "false",
      },
    ]);
  });

  it("refuses an album reference as a library context, reading nothing", async () => {
    const target = stub(byDownload({}));
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const album = await libraryReference(target.context, { view: "albums", artist }, albumId);
    const before = target.requests.length;

    const outcome = onlyOutcome(
      await call(inspect, target.context, { source: "library_context", media: album }),
    );
    expect(outcome.error).toMatchObject({
      code: "invalid_input",
      message: "lidarr: media must name a record of kind artist",
    });
    expect(
      target.requests.slice(before).filter((request) => !request.includes("system/status")),
    ).toEqual([]);
  });

  it("refuses a season on an artist's library context, reading nothing", async () => {
    const target = stub(byDownload({}));
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const before = target.requests.length;

    const outcome = onlyOutcome(
      await call(inspect, target.context, {
        source: "library_context",
        media: artist,
        seasonNumber: 1,
      }),
    );
    expect(outcome.error?.code).toBe("invalid_input");
    expect(
      target.requests.slice(before).filter((request) => !request.includes("system/status")),
    ).toEqual([]);
  });

  it("shows the library's tracks as context under their album, never as candidates", async () => {
    const download = [row(3), row(4), row(5)];
    const held = [row(1, { context: true }), row(2, { context: true })];
    const target = stub(byDownload({ "example-download-1": [...download, ...held] }));
    const result = await inspectDownload(target, 501);

    expect(result.candidates.map((candidate) => candidate.tracks)).toEqual([
      ["1073"],
      ["1074"],
      ["1075"],
    ]);
    expect(result.albums).toHaveLength(1);
    expect(result.albums?.[0]).toMatchObject({
      members: 3,
      context: [
        { fileName: "example-1.flac", release: "105", tracks: ["1071"] },
        { fileName: "example-2.flac", release: "105", tracks: ["1072"] },
      ],
    });
    expect(result.albums?.[0]?.candidates).toHaveLength(3);
  });

  it("marks a group whose candidates name two releases as mixed, showing each one's release", async () => {
    const target = stub(
      byDownload({ "example-download-1": [row(1), row(2, { release: 106 }), row(3)] }),
    );
    const result = await inspectDownload(target, 501);

    expect(result.candidates.map((candidate) => candidate.release)).toEqual(["105", "106", "105"]);
    expect(result.albums).toEqual([
      expect.objectContaining({ releases: ["105", "106"], mixed: true, members: 3 }),
    ]);
  });

  it("presents one group per album, each a fact about the whole scan on every page", async () => {
    const target = stub(
      byDownload({
        "example-download-1": [
          row(1),
          row(2, { album: 65, release: 205 }),
          row(3),
          row(4, { album: 65, release: 206 }),
        ],
      }),
    );
    const first = await inspectDownload(target, 501, 2);

    expect(first.candidates).toHaveLength(2);
    expect(first.albums).toEqual([
      expect.objectContaining({
        album: expect.objectContaining({ id: String(albumId) }),
        releases: ["105"],
        mixed: false,
        members: 2,
        candidates: [first.candidates[0]?.reference],
      }),
      expect.objectContaining({
        album: expect.objectContaining({ id: "65" }),
        releases: ["205", "206"],
        mixed: true,
        members: 2,
        candidates: [first.candidates[1]?.reference],
      }),
    ]);
  });

  it("publishes on each page only the groups its candidates belong to", async () => {
    const target = stub(
      byDownload({
        "example-download-1": [row(1), row(2, { album: 65 }), row(3, { album: 66 })],
      }),
    );
    const queue = await queueReference(target.context, 501);
    const page = async (cursor?: string) =>
      onlyOutcome(
        await call(inspect, target.context, {
          source: "queue_item",
          queue,
          pageSize: 1,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );

    const first = await page();
    const firstData = first.data as Inspection;
    expect(firstData.albums?.map((group) => group.album?.id)).toEqual([String(albumId)]);
    const second = await page(first.continuation?.cursor);
    expect((second.data as Inspection).albums?.map((group) => group.album?.id)).toEqual(["65"]);
  });

  it("bounds the candidates, groups, and context it reads by the scan limit, and says so", async () => {
    // One album each, past the scan limit, with the library's tracks of the
    // last album beyond it as context.
    const scan = [
      ...Array.from({ length: defaultScanLimit + 2 }, (_, index) =>
        row(index + 1, { album: 1_000 + index }),
      ),
      row(1, { album: 1_000 + defaultScanLimit + 1, context: true }),
    ];
    const target = stub(byDownload({ "example-download-1": scan }));
    const queue = await queueReference(target.context, 501);
    const outcome = onlyOutcome(
      await call(inspect, target.context, { source: "queue_item", queue, pageSize: 1 }),
    );
    const data = outcome.data as Inspection;

    expect(data.candidates).toHaveLength(1);
    expect(data.albums).toHaveLength(1);
    expect(outcome.warnings).toContain(
      `only the first ${String(defaultScanLimit)} records were examined; narrow the query to see the rest`,
    );
    // Nothing past the bound is read into a group, a context row, or a page.
    expect(outcome.continuation?.hasMore).toBe(true);
  });

  it("shows an album the scan names only by its library tracks, as context with no candidate", async () => {
    const target = stub(
      byDownload({
        "example-download-1": [
          row(1),
          row(2, { album: 65, context: true }),
          row(3, { album: 65, context: true }),
        ],
      }),
    );
    const result = await inspectDownload(target, 501);

    expect(result.candidates).toHaveLength(1);
    expect(result.albums).toEqual([
      expect.objectContaining({ album: expect.objectContaining({ id: String(albumId) }) }),
      {
        album: expect.objectContaining({ kind: "album", id: "65" }),
        media: expect.objectContaining({ kind: "artist", id: String(artistId) }),
        releases: [],
        mixed: false,
        members: 0,
        candidates: [],
        context: [
          { fileName: "example-2.flac", release: "105", tracks: ["1072"] },
          { fileName: "example-3.flac", release: "105", tracks: ["1073"] },
        ],
      },
    ]);
  });

  it("mints no more than a page's worth for albums named only by context rows", async () => {
    // One candidate, then as many context-only albums as the scan limit
    // leaves room for: each would need its own album reference, more than the
    // reference store holds.
    const scan = [
      row(1),
      ...Array.from({ length: defaultScanLimit - 1 }, (_, index) =>
        row(index + 2, { album: 10_000 + index, context: true }),
      ),
    ];
    const state = createWorkflowState();
    const target = stub(byDownload({ "example-download-1": scan }), state);
    const queue = await queueReference(target.context, 501);
    const pageSize = 100;

    const before = state.references.size();
    const outcome = onlyOutcome(
      await call(inspect, target.context, { source: "queue_item", queue, pageSize }),
    );
    const data = outcome.data as Inspection;
    // A candidate reference, an album reference, and an artist reference at
    // most for each entry the page holds.
    expect(state.references.size() - before).toBeLessThanOrEqual(3 * pageSize);
    expect(data.albums).toHaveLength(pageSize);
    expect(outcome.continuation).toMatchObject({ returned: pageSize, hasMore: true });
    // The candidate's own reference survives the page that named it.
    const [candidate] = data.candidates;
    expect(state.references.resolve(candidate?.reference ?? "", "import_candidate").ok).toBe(true);
  });

  it("reaches every album named only by context rows by paging, each on one page", async () => {
    const albums = 250;
    const scan = [
      row(1),
      ...Array.from({ length: albums }, (_, index) =>
        row(index + 2, { album: 10_000 + index, context: true }),
      ),
    ];
    const target = stub(byDownload({ "example-download-1": scan }));
    const queue = await queueReference(target.context, 501);
    const pageSize = 100;

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const outcome = onlyOutcome(
        await call(inspect, target.context, {
          source: "queue_item",
          queue,
          pageSize,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      const data = outcome.data as Inspection;
      const contextOnly = (data.albums ?? []).filter((group) => group.members === 0);
      expect(data.candidates.length + contextOnly.length).toBeLessThanOrEqual(pageSize);
      seen.push(...contextOnly.map((group) => group.album?.id ?? ""));
      cursor = outcome.continuation?.cursor;
      pages += 1;
    } while (cursor !== undefined);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(albums);
    expect(new Set(seen).size).toBe(albums);
  });

  it("finds a row that names no artist on the paged queue, never the unscoped queue details", async () => {
    const target = stub(
      byDownload({ "example-download-2": [row(1, { download: "example-download-2" })] }),
    );
    const result = await inspectDownload(target, 502);

    expect(result.candidates).toHaveLength(1);
    expect(target.requests.some((request) => request.startsWith("GET queue/details"))).toBe(false);
    expect(target.scans[0]).toMatchObject({
      downloadId: "example-download-2",
      replaceExistingFiles: "false",
    });
  });
});

/** The requests a call sent, without the capability probe every call makes first. */
function sentSince(target: Stub, from: number): readonly string[] {
  return target.requests.slice(from).filter((request) => !request.includes("system/status"));
}

describe("Lidarr album reprocessing", () => {
  it("withholds the file name of a library track that quotes a configured key, scanned and re-decided", async () => {
    const key = lidarrEnvironment.LIDARR_API_KEY ?? "";
    const held = { ...row(3, { context: true }), path: `/media/example/${key}/example-3.flac` };
    const target = stub(byDownload({ "example-download-1": [row(1), held] }));
    const scanned = await inspectDownload(target, 501);
    const decided = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: scanned.candidates[0]?.reference,
        mapping: { quality: "MP3-320" },
      }),
    );
    for (const { albums } of [scanned, decided]) {
      expect(albums?.map(({ context }) => context.map((entry) => entry.fileName))).toEqual([
        [withheldTextMarker],
      ]);
    }
  });

  it("corrects a mixed group to the one release the caller chose, on every row, and clears the mark", async () => {
    const download = [row(1), row(2, { release: 106 }), row(3, { context: true })];
    const target = stub(byDownload({ "example-download-1": download }));
    const scanned = await inspectDownload(target, 501);
    expect(scanned.albums?.[0]).toMatchObject({ releases: ["105", "106"], mixed: true });
    const [first, second] = scanned.candidates;

    const corrected = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: second?.reference,
        mapping: { releaseOf: first?.reference },
      }),
    );

    // The whole group, never its context row, with the one release on every
    // row and each flag at its non-destructive value.
    expect(target.reprocessed).toHaveLength(1);
    expect(target.reprocessed[0]).toEqual([
      expect.objectContaining({ trackIds: [1071], albumReleaseId: 105 }),
      expect.objectContaining({ trackIds: [1072], albumReleaseId: 105 }),
    ]);
    for (const element of target.reprocessed[0] ?? []) {
      expect(element).toMatchObject({
        artistId,
        albumId,
        downloadId: "example-download-1",
        replaceExistingFiles: false,
        disableReleaseSwitching: false,
        additionalFile: false,
      });
      // No quality was corrected, so each row's goes back exactly as scanned.
      expect(element.quality).toEqual(row(1).quality);
    }
    expect(corrected.candidates.map((candidate) => candidate.release)).toEqual(["105", "105"]);
    expect(corrected.albums).toEqual([
      expect.objectContaining({
        releases: ["105"],
        mixed: false,
        members: 2,
        candidates: corrected.candidates.map((candidate) => candidate.reference),
        context: [{ fileName: "example-3.flac", release: "105", tracks: ["1073"] }],
      }),
    ]);
    expect(JSON.stringify(corrected)).not.toMatch(/\/media\/example|example-download/u);
  });

  it("keeps a group's earlier corrections when the next reprocess corrects something else", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2, { release: 106 })] }));
    const [first, second] = (await inspectDownload(target, 501)).candidates;
    const released = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: second?.reference,
        mapping: { releaseOf: first?.reference, releaseGroup: "EXAMPLEGRP1" },
      }),
    );

    // A quality alone, on a candidate the corrected group published.
    const requalified = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: released.candidates[1]?.reference,
        mapping: { quality: "MP3-320" },
      }),
    );
    expect(target.reprocessed).toHaveLength(2);
    for (const element of target.reprocessed[1] ?? []) {
      expect(element).toMatchObject({
        albumReleaseId: 105,
        releaseGroup: "EXAMPLEGRP1",
        quality: { quality: { id: 4, name: "MP3-320" } },
      });
    }
    expect(requalified.albums?.[0]).toMatchObject({ releases: ["105"], mixed: false });

    // And a further reprocess naming nothing new keeps every one of them.
    await call(inspect, target.context, {
      source: "candidate_reprocess",
      candidate: requalified.candidates[0]?.reference,
      mapping: {},
    });
    expect(target.reprocessed).toHaveLength(3);
    for (const element of target.reprocessed[2] ?? []) {
      expect(element).toMatchObject({
        albumReleaseId: 105,
        releaseGroup: "EXAMPLEGRP1",
        quality: { quality: { id: 4, name: "MP3-320" } },
      });
    }
  });

  it("drops an earlier release correction when a later one moves the group to another album", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2, { release: 106 })] }));
    const [first, second] = (await inspectDownload(target, 501)).candidates;
    const released = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: second?.reference,
        mapping: { releaseOf: first?.reference },
      }),
    );
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const other = await libraryReference(target.context, { view: "albums", artist }, 65);

    await call(inspect, target.context, {
      source: "candidate_reprocess",
      candidate: released.candidates[0]?.reference,
      mapping: { album: other },
    });
    for (const element of target.reprocessed[1] ?? []) {
      expect(element).toMatchObject({ albumId: 65 });
      expect(element).not.toHaveProperty("albumReleaseId");
    }
  });

  it("refuses, sending nothing, a reprocess once the queue row names another download", async () => {
    const queue = queueRows.map((entry) => ({ ...entry }));
    const files = [row(1), row(2)];
    const target = stub(
      byDownload({ "example-download-1": files, "example-download-3": files }),
      undefined,
      { queue },
    );
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const first = queue.find((entry) => entry.id === 501);
    if (first !== undefined) {
      first.downloadId = "example-download-3";
    }

    const outcome = onlyOutcome(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: candidate?.reference,
        mapping: { releaseGroup: "EXAMPLEGRP1" },
      }),
    );
    expect(outcome.error?.code).toBe("stale_reference");
    expect(target.reprocessed).toEqual([]);
  });

  it("holds a candidate mapped to no album to the download it was inspected from", async () => {
    const queue = queueRows.map((entry) => ({ ...entry }));
    const files = [
      { ...row(1), album: null, albumReleaseId: null },
      { ...row(2), album: null, albumReleaseId: null },
    ];
    const target = stub(
      byDownload({ "example-download-1": files, "example-download-3": files }),
      undefined,
      { queue },
    );
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const other = await libraryReference(target.context, { view: "albums", artist }, 65);
    const correct = async () =>
      onlyOutcome(
        await call(inspect, target.context, {
          source: "candidate_reprocess",
          candidate: candidate?.reference,
          mapping: { album: other },
        }),
      );

    // From the download it was inspected from, the correction goes through.
    expect((await correct()).status).toBe("ok");
    expect(target.reprocessed).toHaveLength(1);

    // Once its queue row names another download, nothing is sent.
    const first = queue.find((entry) => entry.id === 501);
    if (first !== undefined) {
      first.downloadId = "example-download-3";
    }
    expect((await correct()).error?.code).toBe("stale_reference");
    expect(target.reprocessed).toHaveLength(1);
  });

  it("refuses, sending nothing, a reprocess once the album is no longer the group it was", async () => {
    // A scan now cut short by the limit, one naming a file of the album without a
    // path, and one holding a new file of it.
    const cut = Array.from({ length: defaultScanLimit }, (_, index) =>
      row(index + 10, { album: 10_000 + index }),
    );
    const byHand = { code: "conflict", recoverable: false, remediation: importByHand };
    for (const { added, message, error } of [
      { added: cut, message: "more files than one scan reads", error: byHand },
      {
        added: [{ ...row(3), path: null, relativePath: null }],
        message: "without a path",
        error: byHand,
      },
      {
        added: [row(3)],
        message: "is now there",
        error: { code: "stale_reference", recoverable: true },
      },
    ]) {
      const files = [row(1), row(2)];
      const target = stub(byDownload({ "example-download-1": files }));
      const [candidate] = (await inspectDownload(target, 501)).candidates;
      files.push(...added);
      const scans = target.scans.length;

      const outcome = onlyOutcome(
        await call(inspect, target.context, {
          source: "candidate_reprocess",
          candidate: candidate?.reference,
          mapping: { releaseGroup: "EXAMPLEGRP1" },
        }),
      );
      expect(outcome.error).toMatchObject(error);
      expect(outcome.error?.message).toContain(message);
      expect(target.scans).toHaveLength(scans + 1);
      expect(target.reprocessed).toEqual([]);
      expect(target.commands).toEqual([]);
    }
  });

  it("refuses, sending nothing, a reprocess that would still name two releases for the album", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2, { release: 106 })] }));
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const before = target.requests.length;

    const outcome = onlyOutcome(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: candidate?.reference,
        mapping: { releaseGroup: "EXAMPLEGRP1" },
      }),
    );
    expect(outcome.error?.code).toBe("invalid_input");
    expect(outcome.error?.message).toContain("more than one release");
    expect(target.reprocessed).toEqual([]);
    expect(sentSince(target, before).every((request) => request.startsWith("GET"))).toBe(true);
  });

  it("refuses a correction naming what an album takes none of, before any request", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1)] }));
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const releaseGroup = "EXAMPLEGRP1";
    const before = target.requests.length;
    const correct = async (mapping: Record<string, unknown>) =>
      onlyOutcome(
        await call(inspect, target.context, {
          source: "candidate_reprocess",
          candidate: candidate?.reference,
          mapping,
        }),
      );

    for (const [field, value] of [
      ["tracks", [artist]],
      ["episodes", [artist]],
      ["languages", ["English"]],
    ] as const) {
      // Alone, leaving it out would leave no correction.
      expect((await correct({ [field]: value })).error, field).toMatchObject({
        code: "unsupported_capability",
        recoverable: false,
        remediation: `This application does not take mapping.${field}.`,
      });
      expect((await correct({ [field]: value, releaseGroup })).error, field).toMatchObject({
        code: "invalid_input",
        recoverable: true,
        remediation: `Leave out mapping.${field}.`,
      });
    }
    expect(sentSince(target, before)).toEqual([]);

    expect((await correct({ releaseGroup })).status).toBe("ok");
    expect(target.reprocessed.map((rows) => rows.map((sent) => sent.releaseGroup))).toEqual([
      [releaseGroup],
    ]);
  });

  it("refuses a release named by a candidate of another album, before any request", async () => {
    const target = stub(
      byDownload({ "example-download-1": [row(1), row(2, { album: 65, release: 205 })] }),
    );
    const [mine, other] = (await inspectDownload(target, 501)).candidates;
    const before = target.requests.length;

    const outcome = onlyOutcome(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: mine?.reference,
        mapping: { releaseOf: other?.reference },
      }),
    );
    expect(outcome.error?.code).toBe("invalid_input");
    expect(sentSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, when a file of the group is no longer where it was inspected", async () => {
    const files = [row(1), row(2)];
    const scan = { "example-download-1": files };
    const target = stub(byDownload(scan));
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    files.pop();

    const outcome = onlyOutcome(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: candidate?.reference,
        mapping: { releaseGroup: "EXAMPLEGRP1" },
      }),
    );
    expect(outcome.error?.code).toBe("stale_reference");
    expect(target.reprocessed).toEqual([]);
  });

  it("refuses, sending nothing, a group whose files name no artist or no album", async () => {
    for (const unmapped of [{ artist: null }, { album: null }]) {
      const target = stub(
        byDownload({
          "example-download-1": [
            { ...row(1), ...unmapped },
            { ...row(2), ...unmapped },
          ],
        }),
      );
      const [candidate] = (await inspectDownload(target, 501)).candidates;
      const before = target.requests.length;

      const outcome = onlyOutcome(
        await call(inspect, target.context, {
          source: "candidate_reprocess",
          candidate: candidate?.reference,
          mapping: { releaseGroup: "EXAMPLEGRP1" },
        }),
      );
      expect(outcome.error?.code, JSON.stringify(unmapped)).toBe("invalid_input");
      expect(target.reprocessed).toEqual([]);
      expect(sentSince(target, before).every((request) => request.startsWith("GET"))).toBe(true);
    }
  });

  it("sends every flag on a row whose artist the caller corrects", async () => {
    const target = stub(
      byDownload({
        "example-download-1": [
          { ...row(1), artist: null },
          { ...row(2), artist: null },
        ],
      }),
    );
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);

    inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: candidate?.reference,
        mapping: { media: artist },
      }),
    );
    expect(target.reprocessed[0]).toHaveLength(2);
    for (const element of target.reprocessed[0] ?? []) {
      expect(element).toMatchObject({
        artistId,
        albumId,
        albumReleaseId: 105,
        replaceExistingFiles: false,
        disableReleaseSwitching: false,
        additionalFile: false,
      });
    }
  });

  it("refuses, sending nothing, an album group too large to reprocess as one, whatever it is corrected to", async () => {
    const files = Array.from({ length: maxAlbumGroupMembers + 1 }, (_, index) => row(index + 1));
    const target = stub(byDownload({ "example-download-1": files }));
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const before = target.requests.length;

    // A field the application does not take is not named: leaving it out would not help.
    for (const extra of [{}, { languages: ["English"] }]) {
      const outcome = onlyOutcome(
        await call(inspect, target.context, {
          source: "candidate_reprocess",
          candidate: candidate?.reference,
          mapping: { releaseGroup: "EXAMPLEGRP1", ...extra },
        }),
      );
      expect(outcome.error).toMatchObject({
        code: "invalid_input",
        recoverable: false,
        remediation: "This server cannot reprocess that candidate, whatever mapping names.",
      });
    }
    expect(sentSince(target, before)).toEqual([]);
  });

  it("reprocesses the missing tracks of a partly held album without the library's own", async () => {
    const download = [row(3), row(4), row(5)];
    const held = [row(1, { context: true }), row(2, { context: true })];
    const target = stub(byDownload({ "example-download-1": [...download, ...held] }));
    const [candidate] = (await inspectDownload(target, 501)).candidates;

    const result = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: candidate?.reference,
        mapping: { releaseGroup: "EXAMPLEGRP1" },
      }),
    );
    expect(target.reprocessed[0]?.map((element) => element.trackIds)).toEqual([
      [1073],
      [1074],
      [1075],
    ]);
    expect(result.candidates.map((entry) => entry.tracks)).toEqual([["1073"], ["1074"], ["1075"]]);
    expect(result.albums?.[0]).toMatchObject({
      members: 3,
      context: [{ tracks: ["1071"] }, { tracks: ["1072"] }],
    });
  });
});

describe("a Lidarr manual import", () => {
  it("is never sent file by file, so the album sender's guard cannot be bypassed", async () => {
    const target = stub(byDownload({}));
    const client = target.context.registry.adapter("lidarr")?.client;
    if (client === undefined) {
      throw new Error("Expected a Lidarr adapter");
    }
    await expect(
      submitManualImport(
        client,
        "lidarr",
        [
          {
            origin: { sourceKind: "tracked_download", queueItemId: 501 },
            identity: "x",
            patch: {},
          },
        ],
        "auto",
      ),
    ).rejects.toThrow("lidarr: a file-by-file manual import is not available");
    expect(target.requests).toEqual([]);
  });
});

describe("the Lidarr album sender", () => {
  const member = (overrides: Partial<AlbumMemberRequest> = {}): AlbumMemberRequest => ({
    origin: { sourceKind: "tracked_download", queueItemId: 501 },
    identity: "0123456789abcdef",
    downloadIdentity: "fedcba9876543210",
    sizeBytes: 1_000,
    ...overrides,
    patch: { mediaId: 17, albumId: 64, releaseId: 105, trackIds: [1071], ...overrides.patch },
  });

  it("refuses an unsound selection before any request", async () => {
    const other = { identity: "1123456789abcdef" };
    const cases: Readonly<Record<string, readonly AlbumGroupRequest[]>> = {
      "no groups": [],
      "an empty group": [{ albumId: 64, members: [] }],
      "an album named twice": [
        { albumId: 64, members: [member()] },
        { albumId: 64, members: [member(other)] },
      ],
      "a file named twice": [{ albumId: 64, members: [member(), member()] }],
      "another album": [
        { albumId: 64, members: [member(), member({ ...other, patch: { albumId: 65 } as never })] },
      ],
      "another artist": [
        { albumId: 64, members: [member(), member({ ...other, patch: { mediaId: 30 } as never })] },
      ],
      "another release": [
        {
          albumId: 64,
          members: [member(), member({ ...other, patch: { releaseId: 106 } as never })],
        },
      ],
      "another download": [
        {
          albumId: 64,
          members: [member(), member({ ...other, downloadIdentity: "aaaaaaaaaaaaaaaa" })],
        },
      ],
      "a tracked file of no download": [
        { albumId: 64, members: [member({ downloadIdentity: undefined })] },
      ],
    };
    for (const [label, groups] of Object.entries(cases)) {
      const target = stub(byDownload({}));
      const client = target.context.registry.adapter("lidarr")?.client;
      if (client === undefined) {
        throw new Error("Expected a Lidarr adapter");
      }
      const submission = await submitAlbumImport(client, "lidarr", groups, "auto");
      expect(submission.status, label).toBe("unattempted");
      expect(target.requests, label).toEqual([]);
    }
  });
});

describe("a Lidarr manual-import row", () => {
  it("carries every flag at its non-destructive value, whatever its mapping names", () => {
    const context = { application: "lidarr", sourceKind: "tracked_download" } as const;
    const path = "/media/example/example-1.flac";
    const flags = {
      replaceExistingFiles: false,
      disableReleaseSwitching: false,
      additionalFile: false,
    };
    // Mapped to nothing at all: no artist, no album, no release, no tracks.
    const unmapped = importFileFields(
      context,
      { ...row(1), artist: null, album: null, albumReleaseId: null, tracks: null } as never,
      path,
      {},
    );
    expect(unmapped).toMatchObject(flags);
    expect(unmapped).not.toHaveProperty("artistId");
    expect(importFileFields(context, row(1) as never, path, {})).toMatchObject({
      ...flags,
      artistId,
      albumId,
    });
  });
});

/** Every request a call sent that writes, as `METHOD route`. */
/** The last answer a call was served, which is the one a refused call stopped at. */
function lastSince(target: Stub, from: number): string | undefined {
  return sentSince(target, from).at(-1);
}

function writesSince(target: Stub, from: number): readonly string[] {
  return target.requests
    .slice(from)
    .filter((request) => !request.startsWith("GET"))
    .map((request) => request.split("?")[0] ?? request);
}

async function importAll(
  target: Stub,
  candidates: readonly (string | undefined)[],
  mode: "plan" | "apply" = "apply",
) {
  return call(execute, target.context, { mode, importMode: "auto", candidates });
}

function references(result: Inspection): readonly string[] {
  return result.candidates.map((candidate) => candidate.reference);
}

function mediaContext(target: Stub) {
  const { registry, state } = target.context;
  return {
    registry,
    defaults: noMediaDefaults,
    clock: state.clock,
    titleLocks: state.titleLocks,
    claims: state.downloadClaims,
    downloadWrites: state.downloadWrites,
  };
}

const unansweredImportAdvice =
  "An unanswered album import holds its album and files and blocks replacements, destructive queue deletions, all artist removals, removal of this album and removal of other albums with their files until this server restarts. Ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server.";
const unansweredReplacementAdvice =
  "An unanswered replacement or queue deletion holds its download and blocks album imports until this server restarts. Ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server.";

/** Waiting comes first; the operator verifies everything a restart would forget. */
const missingCommandAdvice =
  /Retry in a minute\. If the import command record stays missing, ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server\./;

describe("Lidarr album import", () => {
  const album = { kind: "album", id: "00000000-0000-4000-8000-000000000005" } as const;

  it("advises operator verification before restart for both import paths held by a removal", async () => {
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      queue: [{ ...queueRows[0] }],
    });
    const media = mediaContext(target);
    const adapter = media.registry.adapter("lidarr");
    if (!adapter) throw new Error("Expected adapter");
    const externalId = String(artists.find((r) => r.id === artistId)?.foreignArtistId);
    const held = await reserveAlbumRemoval(
      media,
      adapter,
      album.id,
      { id: albumId, parent: { id: artistId, externalId } },
      false,
    );
    if (!held.ok) throw new Error("Expected album reservation");
    held.retain();
    held.release();
    const advice = /removal.*operator.*verify.*before restarting/i;
    const tokens = references(await inspectDownload(target, 501));
    expect(onlyOutcome(await importAll(target, tokens)).error?.remediation).toMatch(advice);
    expect((await fixTitle(media, album)).errors).toEqual([
      {
        code: "conflict",
        message: "An earlier album removal may still be running.",
        recoverable: false,
        remediation:
          "An unanswered change blocks other changes until this server restarts. Ask this server's operator to verify that all imports have ended and that no outstanding request can still start an import, change records or delete files before restarting it.",
      },
    ]);
    expect((await readStatus(media, album)).warnings.join(" ")).toMatch(advice);
    expect(target.commands).toEqual([]);
  });
  it("names every write a restart would forget, not only the import that blocks", async () => {
    // An unanswered removal of another album is held beside the import before it answers.
    const target: Stub = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      command: "lost",
      onCommand: async () => {
        const media = mediaContext(target);
        const adapter = media.registry.adapter("lidarr");
        if (!adapter) throw new Error("Expected adapter");
        const other = await reserveAlbumRemoval(
          media,
          adapter,
          "00000000-0000-4000-8000-000000000099",
          { id: albumId + 1000, parent: { id: artistId, externalId: "example-artist" } },
          false,
        );
        if (!other.ok) throw new Error("Expected album reservation");
        other.retain();
        expect(media.claims.pending()).toHaveLength(1);
      },
    });
    const tokens = references(await inspectDownload(target, 501));

    const result = await importAll(target, tokens);

    expect(target.commands).toHaveLength(1);
    expect(target.context.state.downloadClaims.pending()).toHaveLength(2);
    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(result).error).toMatchObject({
      code: "unavailable_application",
      recoverable: false,
      remediation: unansweredImportAdvice,
    });
  });

  async function recordDeletion(
    target: Stub,
    kind: string,
    deleteFiles: boolean,
    selected = kind === "artist" ? artistId : albumId,
  ) {
    const artist = await libraryReference(
      target.context,
      { view: "artists" },
      kind === "artist" ? selected : artistId,
    );
    const record =
      kind === "artist"
        ? artist
        : await libraryReference(target.context, { view: "albums", artist }, selected);
    const tool = findToolDefinition("arr_library_change") as ToolDefinition;
    return () =>
      tool.handle(
        target.context,
        tool.inputSchema.parse({
          intent: "delete_media",
          mode: "apply",
          items: [record],
          deleteFiles,
          addImportListExclusion: false,
        }),
      );
  }

  async function removalFor(
    target: Stub,
    toolset: string,
    kind: string,
    deleteFiles: boolean,
    selected: number,
  ) {
    if (toolset === "media") {
      const id = String(artists.find((row) => row.id === selected)?.foreignArtistId);
      return async () => {
        const result = await removeTitle(mediaContext(target), { kind: "artist", id, deleteFiles });
        return {
          ok: result.errors.length === 0,
          outcome: result.outcome ?? result.errors[0]?.code,
          error: result.errors[0],
        };
      };
    }
    const remove = await recordDeletion(target, kind, deleteFiles, selected);
    return async () => {
      const result = await remove();
      return {
        ok: result.status === "ok",
        outcome: result.mutation?.receipt?.state,
        error: onlyOutcome(result).error,
      };
    };
  }

  // The import validated under artist 17. Artist 18 can acquire that
  // album after validation and before the queued command finishes.
  const removals = [
    { kind: "artist", selected: artistId, deleteFiles: true },
    { kind: "artist", selected: artistId, deleteFiles: false },
    { kind: "artist", selected: 18, deleteFiles: false },
    { kind: "album", selected: albumId, deleteFiles: true },
    { kind: "album", selected: albumId, deleteFiles: false },
  ].flatMap((removal) =>
    (removal.kind === "artist" ? ["arr", "media"] : ["arr"]).flatMap((toolset) =>
      ["explicit", "fix"].map((caller) => ({ ...removal, caller, toolset })),
    ),
  );
  describe.each(removals)(
    "$toolset $kind $selected deletion during import ($caller, deleteFiles: $deleteFiles)",
    ({ caller, kind, selected, deleteFiles, toolset }) => {
      const success = toolset === "media" ? "removed" : "succeeded";
      it.each([200, 500, 400])(
        "remembers a deletion that finished during validation unless refused (HTTP %s)",
        async (status) => {
          let during: (() => Promise<void>) | undefined;
          let outcome: string | undefined;
          const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
            queue: [{ ...queueRows[0] }],
            onValidation: async () => during?.(),
            recordDelete: async () => jsonResponse({}, status),
          });
          const remove = await removalFor(target, toolset, kind, deleteFiles, selected);
          const tokens = references(await inspectDownload(target, 501));
          during = async () => {
            during = undefined;
            outcome = (await remove()).outcome;
          };
          const run = async () =>
            caller === "explicit"
              ? onlyOutcome(await importAll(target, tokens)).error?.remediation
              : (await fixTitle(mediaContext(target), album)).downloads?.[0]?.reason;
          const result = await run();
          expect(outcome).toBe(
            status === 200
              ? success
              : toolset === "media"
                ? status === 400
                  ? "upstream_rejection"
                  : "unexpected_response"
                : status === 400
                  ? "failed"
                  : "outcome_unknown",
          );
          if (status !== 400) {
            expect(target.commands).toHaveLength(0);
            expect(result).toMatch(deleteFiles ? /file deletion/i : /record deletion/i);
            expect(target.context.state.downloadClaims.size).toBe(0);
            // A fresh call can proceed after the operator has checked the files.
            await run();
          }
          expect(target.commands).toHaveLength(1);
        },
      );

      it("refuses an import that runs entirely within the DELETE request", async () => {
        let blocked: string | undefined;
        const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
          queue: [{ ...queueRows[0] }],
          recordDelete: async () => {
            blocked =
              caller === "explicit"
                ? onlyOutcome(await importAll(target, tokens)).error?.code
                : (await fixTitle(mediaContext(target), album)).downloads?.[0]?.action;
            return jsonResponse({});
          },
        });
        const remove = await removalFor(target, toolset, kind, deleteFiles, selected);
        const tokens = references(await inspectDownload(target, 501));
        expect(await remove()).toMatchObject({ ok: true, outcome: success });
        expect(blocked).toBe(caller === "explicit" ? "conflict" : "none");
        expect(target.commands).toHaveLength(0);
        expect(target.context.state.downloadClaims.size).toBe(0);
      });

      it.each([200, 500, 400])(
        "starts validation while DELETE is in flight and resumes it after HTTP %s",
        async (status) => {
          let started!: () => void;
          const validating = new Promise<void>((resolve) => {
            started = resolve;
          });
          let resume!: () => void;
          const released = new Promise<void>((resolve) => {
            resume = resolve;
          });
          let pending: Promise<unknown> | undefined;
          let deleting = false;
          const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
            queue: [{ ...queueRows[0] }],
            onValidation: async () => {
              if (!deleting) return;
              started();
              await released;
            },
            recordDelete: async () => {
              deleting = true;
              pending =
                caller === "explicit"
                  ? importAll(target, tokens)
                  : fixTitle(mediaContext(target), album);
              await validating;
              return jsonResponse({}, status);
            },
          });
          const remove = await removalFor(target, toolset, kind, deleteFiles, selected);
          const tokens = references(await inspectDownload(target, 501));
          await remove();
          resume();
          expect(pending).toBeDefined();
          await pending;
          expect(target.commands).toHaveLength(status === 400 ? 1 : 0);
        },
      );

      it.each(["accepted", "lost"] as const)(
        "refuses deletion at dispatch and while the command remains pending (%s)",
        async (command) => {
          let during: string | undefined;
          let status = "started";
          let parent = artistId;
          const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
            command,
            albumIdentity: () => ({ artistId: parent }),
            queue: [{ ...queueRows[0] }],
            recordDelete: async () => jsonResponse({}),
            onCommand: async () => {
              if (kind === "artist") parent = selected;
              during = (await remove()).error?.code;
            },
            commandList: () => [{ id: 77, name: "ManualImport", status }],
          });
          const remove = await removalFor(target, toolset, kind, deleteFiles, selected);
          if (caller === "explicit")
            await importAll(target, references(await inspectDownload(target, 501)));
          else await fixTitle(mediaContext(target), album);
          expect(during).toBe("conflict");
          const pending = (await remove()).error;
          expect(pending?.code).toBe("conflict");
          expect(target.requests.some((request) => request.startsWith("DELETE"))).toBe(false);
          expect(target.context.state.downloadClaims.size).toBe(1);
          if (command === "lost") {
            expect(pending?.remediation).toContain("all artist removals");
            expect(pending).toMatchObject({
              recoverable: false,
              remediation: expect.stringContaining("restart"),
            });
          } else {
            status = "completed";
            expect(await remove()).toMatchObject({ ok: true, outcome: success });
            expect(target.context.state.downloadClaims.size).toBe(0);
          }
        },
      );
    },
  );

  it("allows an import during a sibling album deletion that keeps its files", async () => {
    let during: (() => Promise<void>) | undefined;
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      queue: [{ ...queueRows[0] }],
      onValidation: async () => during?.(),
      recordDelete: async () => jsonResponse({}, 500),
    });
    const remove = await recordDeletion(target, "album", false, 65);
    during = async () => {
      during = undefined;
      expect((await remove()).mutation?.receipt?.state).toBe("outcome_unknown");
    };
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "import_started" },
    ]);
    expect(target.commands).toHaveLength(1);
  });

  function failedDownload(): Row {
    return { ...queueRows[0], trackedDownloadState: "downloadFailed" };
  }

  for (const removal of [
    { intent: "blocklist_and_remove", replacementSearch: "allow" },
    { intent: "remove_from_client_and_delete_data" },
  ]) {
    it.each([
      ["arr_import_execute", "import"],
      ["arr_import_execute", "delete"],
      ["media_fix", "import"],
      ["media_fix", "delete"],
    ])(`excludes %s and ${removal.intent} during dispatch (%s first)`, async (tool, first) => {
      let blocked: string | undefined;
      let writes: readonly string[] | undefined;
      const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
        queue: [{ ...queueRows[0] }, { ...queueRows[3], albumId: 65 }],
        onCommand: async () => {
          if (first !== "import") return;
          const from = target.requests.length;
          blocked = onlyOutcome(await remove()).error?.code;
          writes = writesSince(target, from);
        },
        onDelete: async () => {
          if (first !== "delete") return;
          const from = target.requests.length;
          blocked = await start();
          writes = writesSince(target, from);
        },
      });
      const items = [await queueReference(target.context, 504)];
      const files = references(await inspectDownload(target, 501));
      const remove = () => call(resolve, target.context, { mode: "apply", items, ...removal });
      const start = async () => {
        if (tool === "media_fix") {
          return (await fixTitle(mediaContext(target), album)).downloads?.[0]?.action;
        }
        return onlyOutcome(await importAll(target, files)).error?.code ?? "import_started";
      };
      if (first === "import") {
        expect(await start()).toBe("import_started");
        expect(blocked).toBe("conflict");
      } else {
        expect((await remove()).mutation?.receipt?.state).toBe("succeeded");
        expect(blocked).toBe(tool === "media_fix" ? "none" : "conflict");
      }
      // The explicit import revalidates its mapping with POST manualimport
      // before reserving. Only POST command starts an import.
      expect(writes).toEqual(
        first === "delete" && tool === "arr_import_execute" ? ["POST manualimport"] : [],
      );
    });
  }

  it("skips command reads when an unanswered sibling import already bars deletion", async () => {
    const files = [row(1), row(6, { album: 65, release: 205, tracks: [11076] })];
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      queue: [failedDownload()],
      onCommand: async () => {
        if (target.commands.length === 2) throw new TypeError("the connection was reset");
      },
    });
    const [a, b] = references(await inspectDownload(target, 501));
    expect((await importAll(target, [a])).status).toBe("ok");
    expect((await importAll(target, [b])).mutation?.receipt?.state).toBe("outcome_unknown");
    const from = target.requests.length;
    const result = await call(resolve, target.context, {
      mode: "apply",
      intent: "remove_from_client_and_delete_data",
      items: [await queueReference(target.context, 501)],
    });
    expect(target.requests.slice(from).some((request) => request.startsWith("GET command"))).toBe(
      false,
    );
    expect(onlyOutcome(result).error).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation: expect.stringContaining("queue deletion"),
    });
    expect(writesSince(target, from)).toEqual([]);
  });

  it("holds an unreadable successful deletion until a complete queue omits both identities", async () => {
    let incomplete = false;
    const queue = [{ ...queueRows[0] }, { ...queueRows[3], albumId: 65 }];
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      queue,
      queueTotal: () => queue.length + (incomplete ? 1 : 0),
      unreadableDelete: true,
    });
    const files = references(await inspectDownload(target, 501));
    const items = [await queueReference(target.context, 504)];
    const from = target.requests.length;
    const deleted = await call(resolve, target.context, {
      mode: "apply",
      intent: "remove_from_client_and_delete_data",
      items,
    });
    expect(deleted.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(deleted).error?.code).toBe("unexpected_response");
    expect(JSON.stringify(deleted)).not.toContain("restart");
    expect(target.requests.slice(from).filter((r) => r.startsWith("GET queue?"))).toHaveLength(2);
    const blocked = async () => {
      const result = await importAll(target, files);
      expect(onlyOutcome(result).error).toMatchObject({ code: "conflict", recoverable: true });
      expect(JSON.stringify(result)).not.toContain("restart");
      expect(target.commands).toEqual([]);
    };
    queue[1] = { ...queue[1], id: 600 };
    await blocked();
    queue[1] = { ...queue[1], id: 504, downloadId: "changed" };
    await blocked();
    queue.pop();
    incomplete = true;
    await blocked();
    incomplete = false;
    expect((await importAll(target, files)).status).toBe("ok");
    expect(target.commands).toHaveLength(1);
  });

  it.each(["accepted", "lost"] as const)(
    "guards a planned queue deletion during and after an explicit library import (%s)",
    async (command) => {
      const current = { id: 77, name: "ManualImport", status: "started" };
      let during: ToolResult<unknown> | undefined;
      const target = stub(byDownload({ library: [{ ...row(3), downloadId: null }] }), undefined, {
        queue: [failedDownload()],
        command,
        commandList: () => [current],
        onCommand: async () => {
          during = await remove();
        },
      });
      const { context } = target;
      const items = [await queueReference(context, 501)];
      const intent = { items, intent: "blocklist_and_remove", replacementSearch: "allow" };
      const plan = await call(resolve, context, { ...intent, mode: "plan" });
      const remove = () => call(resolve, context, { mode: "apply", plan: plan.mutation?.plan });
      const artist = await libraryReference(context, { view: "artists" }, artistId);
      const files = inspection(
        await call(inspect, context, { source: "library_context", media: artist }),
      );
      await importAll(target, references(files));
      expect(during?.mutation?.receipt?.state).toBe("failed");
      expect(during?.applications[0]?.items?.[0]?.error?.code).toBe("conflict");
      const blocked = await call(resolve, context, { mode: "apply", ...intent });
      expect(onlyOutcome(blocked).error).toMatchObject({
        code: "conflict",
        recoverable: command === "accepted",
      });
      expect(target.requests.some((request) => request.startsWith("DELETE"))).toBe(false);
      if (command === "lost") {
        expect(onlyOutcome(blocked).error?.remediation).toContain("restart");
        const ignored = await call(resolve, context, {
          mode: "apply",
          intent: "ignore_tracking",
          items,
        });
        expect(ignored.mutation?.receipt?.state).toBe("succeeded");
      } else {
        current.status = "completed";
        expect((await remove()).mutation?.receipt?.state).toBe("succeeded");
        expect((await remove()).mutation?.receipt?.state).toBe("succeeded");
        expect(context.state.downloadClaims.size).toBe(0);
      }
      expect(target.requests.filter((request) => request.startsWith("DELETE"))).toHaveLength(1);
    },
  );

  it.each([200, 400, 404, 500])(
    "guards both import paths against queue data deletion even across distinct downloads (HTTP %i)",
    async (deleteStatus) => {
      const queue = [{ ...queueRows[0] }, { ...queueRows[3], albumId: 65 }];
      let during: string | undefined;
      const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
        queue,
        deleteStatus,
        onDelete: async () => {
          during = onlyOutcome(await importAll(target, files)).error?.code;
          if (deleteStatus === 500) queue.pop();
        },
      });
      const files = references(await inspectDownload(target, 501));
      const items = [await queueReference(target.context, 504)];
      const deleted = await call(resolve, target.context, {
        intent: "remove_from_client_and_delete_data",
        mode: "apply",
        items,
      });
      expect(during).toBe("conflict");
      expect(deleted.mutation?.receipt?.state).toBe(
        deleteStatus === 400 || deleteStatus === 404 ? "failed" : "succeeded",
      );
      const fix = () => fixTitle(mediaContext(target), album);
      if (deleteStatus === 404 || deleteStatus === 500) {
        expect((await fix()).downloads).toMatchObject([{ action: "none" }]);
        expect(target.commands).toHaveLength(0);
        if (deleteStatus === 500) {
          // Reconciliation confirms the queue effect but cannot rule out a late client delete.
          expect(onlyOutcome(deleted).items?.[0]?.warnings).toContain(unansweredReplacementAdvice);
          expect(onlyOutcome(await importAll(target, files)).error).toMatchObject({
            code: "conflict",
            recoverable: false,
            remediation: unansweredReplacementAdvice,
          });
          return;
        }
        queue.pop();
      }
      expect((await fix()).downloads).toMatchObject([{ action: "import_started" }]);
      expect(target.commands).toHaveLength(1);
    },
  );

  it("refreshes a media import before checking a queue plan against the current download", async () => {
    const queue = [{ ...queueRows[0] }];
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      queue,
      commandList: () => {
        queue[0] = { ...queue[0], albumId: 65 };
        return [{ id: 77, name: "ManualImport", status: "completed" }];
      },
    });
    const { context } = target;
    const items = [await queueReference(context, 501)];
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "import_started" },
    ]);
    const planned = await call(resolve, context, {
      mode: "plan",
      intent: "remove_from_client_and_delete_data",
      items,
    });
    expect(planned.status).toBe("ok");
    expect(context.state.downloadClaims.size).toBe(1);
    const applied = await call(resolve, context, { mode: "apply", plan: planned.mutation?.plan });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(context.state.downloadClaims.size).toBe(0);
    expect(target.requests.some((request) => request.startsWith("DELETE"))).toBe(false);
  });

  it("retains an unanswered queue deletion across receipt replay and changed queue identities", async () => {
    const queue = [failedDownload()];
    const target = stub(byDownload({}), undefined, { queue, loseDelete: true });
    const { context } = target;
    const args = {
      mode: "apply",
      intent: "blocklist_and_remove",
      replacementSearch: "suppress",
      items: [await queueReference(context, 501)],
    };
    const lost = await call(resolve, context, args);
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(lost).error).toMatchObject({
      recoverable: false,
      remediation: expect.stringContaining("restart"),
    });
    expect((await call(resolve, context, args)).mutation?.receipt).toEqual(lost.mutation?.receipt);
    for (const [id, downloadId] of [
      [501, "changed"],
      [600, "example-download-1"],
    ] as const) {
      queue[0] = { ...failedDownload(), id, downloadId };
      const blocked = await call(resolve, context, {
        ...args,
        items: [await queueReference(context, id)],
      });
      expect(onlyOutcome(blocked).error).toMatchObject({ code: "conflict", recoverable: false });
      expect(JSON.stringify(blocked)).not.toMatch(/example-download|\/media\/example/u);
    }
    expect(writesSince(target, 0)).toEqual(["DELETE queue/501"]);
  });

  it.each(["accepted", "lost", "failed"] as const)(
    "protects a tracked source by both identifiers during and after dispatch (%s)",
    async (command) => {
      const clock = createManualClock();
      const state = createWorkflowState({ clock });
      const queue = [failedDownload()];
      let current: Row = { id: 77, name: "ManualImport", status: "started" };
      let during: string | undefined;
      const target = stub(byDownload({ "example-download-1": [row(3)] }), state, {
        queue,
        command,
        commandList: () => [current],
        onCommand: async () => {
          during = (await fix()).downloads?.[0]?.action;
        },
      });
      const fix = () => fixTitle(mediaContext(target), album);
      const result = await importAll(target, references(await inspectDownload(target, 501)));
      expect(result.status).toBe(command === "accepted" ? "ok" : "error");
      expect(during).toBe("none");
      clock.advance(uncertainCommandWindowMs);
      for (const change of [{ id: 502 }, { downloadId: "example-download-2" }]) {
        queue[0] = { ...failedDownload(), ...change };
        expect((await readStatus(mediaContext(target), album)).downloads).toMatchObject([
          { state: "importing" },
        ]);
        expect((await fix()).downloads).toMatchObject([{ action: "none" }]);
      }
      if (command === "accepted") {
        current = { ...current, id: 78, status: "completed" };
        expect((await fix()).downloads).toMatchObject([{ action: "none" }]);
      }
      expect(target.requests.some((r) => r.startsWith("DELETE"))).toBe(false);
      current = { ...current, id: 77, status: "completed" };
      if (command === "lost" || command === "failed") {
        expect(onlyOutcome(result).error).toMatchObject({
          recoverable: false,
          remediation: expect.stringContaining("restart"),
        });
        const retry = await fix();
        expect(retry.downloads).toMatchObject([{ action: "none" }]);
        expect(retry.errors).toMatchObject([
          { code: "conflict", recoverable: false, remediation: expect.stringContaining("restart") },
        ]);
        expect(target.requests.some((r) => r.startsWith("GET command"))).toBe(false);
      } else {
        expect((await fix()).downloads).toMatchObject([{ action: "replaced" }]);
        expect(state.downloadClaims.size).toBe(0);
      }
    },
  );

  it.each([
    ["library", "import"],
    ["library", "replacement"],
    ["library", "unanswered replacement"],
    ["tracked", "import"],
    ["tracked", "replacement"],
    ["tracked", "unanswered replacement"],
  ])(
    "guards a %s file against replacement without a common queue identity (%s first)",
    async (source, first) => {
      const tracked = source === "tracked";
      const file = {
        ...row(3, { album: 65, release: 205, tracks: [11076] }),
        downloadId: tracked ? "example-download-2" : null,
      };
      const command = { id: 77, name: "ManualImport", status: "queued" };
      let during: string | undefined;
      const queue = [failedDownload()];
      // A distinct download id can name the same output directory.
      if (tracked) queue.push({ ...queueRows[3], albumId: 65, outputPath: queue[0]?.outputPath });
      const target = stub(
        byDownload({ [tracked ? "example-download-2" : "library"]: [file] }),
        undefined,
        {
          queue,
          commandList: () => [command],
          onDelete: async () => {
            if (first === "replacement") during = onlyOutcome(await run()).error?.code;
          },
          loseDelete: first === "unanswered replacement",
        },
      );
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = references(
        tracked
          ? await inspectDownload(target, 504)
          : inspection(
              await call(inspect, target.context, { source: "library_context", media: artist }),
            ),
      );
      const run = () => importAll(target, tokens);
      const fix = () => fixTitle(mediaContext(target), album);
      if (first === "import") {
        expect((await run()).status).toBe("ok");
        expect((await readStatus(mediaContext(target), album)).downloads).toMatchObject([
          { remedy: "none" },
        ]);
        expect((await fix()).downloads).toMatchObject([{ action: "none" }]);
        expect(target.requests.some((r) => r.startsWith("DELETE"))).toBe(false);
        command.status = "completed";
        expect((await fix()).downloads).toMatchObject([{ action: "replaced" }]);
      } else {
        await fix();
        if (first === "unanswered replacement") {
          expect(onlyOutcome(await run()).error?.code).toBe("conflict");
          queue.shift();
          const retry = await run();
          expect(onlyOutcome(retry).error).toMatchObject({
            code: "conflict",
            recoverable: false,
            remediation: expect.stringContaining("restart"),
          });
          expect(target.commands).toHaveLength(0);
        } else {
          expect(during).toBe("conflict");
          expect(target.commands).toHaveLength(0);
          expect((await run()).status).toBe("ok");
        }
      }
    },
  );

  it("lets independent replacements proceed together", async () => {
    const queue = [failedDownload()];
    let during: string | undefined;
    const target = stub(byDownload({}), undefined, {
      queue,
      onDelete: async () => {
        if (queue[0]?.id !== 501) return;
        queue[0] = {
          ...failedDownload(),
          id: 502,
          downloadId: "example-download-2",
          outputPath: "/media/example/example-download-2",
        };
        during = (await fix()).downloads?.[0]?.action;
      },
    });
    const fix = () => fixTitle(mediaContext(target), album);
    expect((await fix()).downloads).toMatchObject([{ action: "replaced" }]);
    expect(during).toBe("replaced");
    expect(target.context.state.downloadClaims.size).toBe(0);
  });

  it("refuses a tracked import during a destructive replacement", async () => {
    let during: string | undefined;
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      queue: [failedDownload()],
      onDelete: async () => {
        during = onlyOutcome(await importAll(target, tokens)).error?.code;
      },
    });
    const tokens = references(await inspectDownload(target, 501));
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "replaced" },
    ]);
    expect(during).toBe("conflict");
    expect(target.commands).toHaveLength(0);
    expect(target.context.state.downloadClaims.size).toBe(0);
  });

  it.each([0, -1])(
    "reconciles command id %i as a lost response in both tools",
    async (commandId) => {
      for (const explicit of [true, false]) {
        const clock = createManualClock();
        const state = createWorkflowState({ clock });
        const command = { id: 77, name: "ManualImport", status: "started" };
        const target = stub(byDownload({ "example-download-1": [row(3)] }), state, {
          queue: [{ ...queueRows[0] }],
          commandId,
          commandList: () => [command],
        });
        if (explicit) {
          const result = await importAll(target, references(await inspectDownload(target, 501)));
          expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
        } else {
          expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
            { action: "none" },
          ]);
        }
        const refresh = () => readStatus(mediaContext(target), album);
        await refresh();
        expect(state.downloadClaims.size).toBe(1);
        expect(target.requests.filter((r) => r.startsWith("GET command"))).toEqual([]);
        clock.advance(uncertainCommandWindowMs);
        await refresh();
        expect(state.downloadClaims.size).toBe(1);
        command.status = "completed";
        await refresh();
        expect(state.downloadClaims.size).toBe(0);
        expect(target.requests.filter((r) => r.startsWith("GET command"))).toEqual([
          "GET command",
          "GET command",
        ]);
      }
    },
  );

  it.each([
    ["C:/downloads/song.flac", "C:/downloads/song.flac."],
    ["C:/downloads/song.flac", "C:/downloads/other.flac "],
    ["C:/downloads/song.flac", "C:/downloads. /song.flac"],
    ["C:/downloads/song.flac", "C:/DOWNLO~1/song.flac"],
    ["C:/downloads/long track.flac", "C:/downloads/LONGTR~1.FLA"],
    ["C:/downloads/song.flac", "C:/downloads/song.flac::$DATA"],
    ["C:/downloads/song.flac", "C:song.flac"],
    ["C:/downloads/song.flac", "\\downloads\\SONG.flac"],
    ["C:/downloads/song.flac", "/downloads/SONG.flac"],
    ["C:/downloads/song.flac", "\\\\?\\C:\\downloads\\song.flac"],
    ["C:/downloads/song.flac", "\\\\.\\C:\\downloads\\song.flac"],
    ["/downloads/song.flac", "/downloads/song.flac."],
    ["/downloads/song.flac", "/downloads/song.flac::$DATA"],
    ["C:/downloads/song.flac", "/downloads/song.flac:stream"],
    ["/downloads/song.flac:stream", "/downloads/song.flac"],
    ["/downloads/song.flac", "/downloads/02: Track.flac."],
    ["/downloads/song.flac", "/downloads/02: Track\u200c.flac"],
    ["/downloads/song.flac", "\\downloads\\.\\song.flac"],
    ["/downloads/song.flac", "/downloads/./SONG.flac"],
    ["/downloads/οσ.flac", "/downloads/old/../ΟΣ.flac"],
    ["//example/share/song.flac", "\\\\example\\share\\song.flac."],
    ["//example/share/song.flac", "//example/share/./song.flac"],
    ["//example/share/song.flac", "//example/share/SONG.FLAC"],
    ["//example/share/song.flac", "//example/share/../share/song.flac"],
    ["//example/share/song.flac", "/song.flac"],
    ["//example/share/song.flac", "C:/song.flac"],
    ["//example/share/song.flac", "\\\\?\\UNC\\example\\share\\song.flac"],
    ["//example/share/song.flac", "//example/share/DOWNLO~1/song.flac"],
    ["/downloads/Artist: Deluxe/song.flac", "/downloads/Artist: Deluxe/SONG.flac"],
  ])("refuses ambiguous album paths %s and %s before reprocessing", async (first, second) => {
    const files = [
      { ...row(1), path: first },
      { ...row(2), path: second },
    ];
    const target = stub(byDownload({ "example-download-1": files }));
    const result = await importAll(target, references(await inspectDownload(target, 501)));
    expect(onlyOutcome(result).error).toMatchObject({
      code: "conflict",
      remediation: expect.stringMatching(/rename|manually/i),
    });
    expect(JSON.stringify(result)).not.toMatch(/downloads|song\.flac|example-download-1/i);
    expect(target.reprocessed).toEqual([]);
    expect(target.commands).toEqual([]);
  });

  it.each([
    ["C:/downloads/01.flac", "C:\\downloads\\02.flac"],
    ["\\\\example\\share\\disc1\\01.flac", "\\\\example\\share\\disc2\\01.flac"],
    ["//example/share/01.flac", "//example/share/02.flac"],
    ["/downloads/Artist - Album: Deluxe/01.flac", "/downloads/Artist - Album: Deluxe/02.flac"],
    ["/downloads/01: Title.flac", "/downloads/02: Title.flac"],
  ])("sends distinct album paths %s and %s exactly as scanned", async (first, second) => {
    const files = [
      { ...row(1), path: first },
      { ...row(2), path: second },
    ];
    const target = stub(byDownload({ "example-download-1": files }));
    const result = await importAll(target, references(await inspectDownload(target, 501)));
    expect(result.status).toBe("ok");
    expect(target.commands).toMatchObject([{ files: [{ path: first }, { path: second }] }]);
    expect(JSON.stringify(result)).not.toMatch(/downloads|example-download-1/i);
  });

  it("gives path guidance when trimming also makes two candidate identities coincide", async () => {
    const files = [
      { ...row(1), path: "C:/downloads/song.flac" },
      { ...row(2), path: "C:/downloads/song.flac " },
    ];
    const target = stub(byDownload({ "example-download-1": files }));
    const result = await importAll(target, references(await inspectDownload(target, 501)));
    expect(onlyOutcome(result).error).toMatchObject({
      code: "invalid_input",
      remediation: expect.stringMatching(/rename|manually/i),
    });
    expect(target.reprocessed).toEqual([]);
    expect(target.commands).toEqual([]);
  });

  it.each([
    ["C:\\downloads\\Album\\..\\01.flac", fileIdentity("/DOWNLOADS/01.FLAC/")],
    ["/downloads/01.flac", fileIdentity("/DOWNLOADS/01.FLAC/")],
    ["//example/share/01.flac", undefined],
    ["/downloads/Album: Deluxe/01.flac", undefined],
  ] as const)("returns only portable source keys for %s", async (path, key) => {
    const target = stub(byDownload({ "example-download-1": [{ ...row(1), path }] }));
    const client = target.context.registry.adapter("lidarr")?.client;
    if (!client) throw new Error("Expected a Lidarr adapter");
    const result = await scanTrackedDownload(
      client,
      "lidarr",
      { queueItemId: 501, mediaId: artistId },
      { offset: 0, pageSize: 10 },
    );
    if (result.status !== "ok") throw new Error("Expected a successful scan");
    const members = result.scan.items.map(({ context }) => ({
      origin: { sourceKind: "tracked_download", queueItemId: 501, mediaId: artistId } as const,
      identity: context.fileIdentity,
      downloadIdentity: context.downloadIdentity,
      sizeBytes: context.sizeBytes,
      inspected: context.selected,
      revision: context.revision,
      patch: { mediaId: artistId, albumId, releaseId: 105, trackIds: [1071] },
    }));
    const validation = await validateAlbumImport(client, "lidarr", [{ albumId, members }]);
    expect(validation).toMatchObject({
      status: "ok",
      sourceFiles: key === undefined ? undefined : [key],
    });
  });

  it.each([
    ["explicit", "explicit"],
    ["explicit", "media"],
    ["media", "explicit"],
    ["media", "media"],
  ] as const)("reserves unkeyable %s paths across tools (%s first)", async (opaque, first) => {
    const queue = [{ ...queueRows[0] }];
    const command = { id: 77, name: "ManualImport", status: "started" };
    const unc = String.raw`\\example\shared\01.flac`;
    const linux = "/media/example/Artist - Album: Deluxe/02.flac";
    const library = { ...row(6, { album: 65, release: 205, tracks: [11076] }), downloadId: null };
    const target = stub(
      byDownload({
        library: [opaque === "explicit" ? { ...library, path: unc } : library],
        "example-download-1": [opaque === "media" ? { ...row(3), path: linux } : row(3)],
      }),
      undefined,
      { queue, commandList: () => [command] },
    );
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const tokens = references(
      inspection(await call(inspect, target.context, { source: "library_context", media: artist })),
    );
    const run = () => importAll(target, tokens);
    const fix = () => fixTitle(mediaContext(target), album);
    if (first === "explicit") {
      expect((await run()).status).toBe("ok");
      expect((await readStatus(mediaContext(target), album)).downloads).toMatchObject([
        { remedy: "none" },
      ]);
      expect((await fix()).downloads).toMatchObject([{ action: "none" }]);
    } else {
      expect((await fix()).downloads).toMatchObject([{ action: "import_started" }]);
      expect(onlyOutcome(await run()).error?.code).toBe("conflict");
    }
    expect(target.commands).toHaveLength(1);
    command.status = "completed";
    if (first === "explicit")
      expect((await fix()).downloads).toMatchObject([{ action: "import_started" }]);
    else expect((await run()).status).toBe("ok");
    expect(target.commands).toHaveLength(2);
    expect(JSON.stringify(target.commands)).toContain(
      JSON.stringify(opaque === "explicit" ? unc : linux),
    );
  });

  it.each([
    ["explicit", "replacement", true],
    ["explicit", "sibling", true],
    ["media", "replacement", true],
    ["media", "sibling", true],
    ["explicit", "sibling", false],
    ["media", "sibling", false],
  ] as const)(
    "protects a held file from a sibling %s import (%s first, file replaced: %s)",
    async (caller, first, replacing) => {
      const command = { id: 77, name: "ManualImport", status: "started" };
      // Neither input path reveals where the file backing track 11076 lives.
      // The sibling album may be moving that file as its own source.
      const target = stub(
        byDownload({
          library: [{ ...row(6, { album: 65, release: 205, tracks: [11076] }), downloadId: null }],
          "example-download-1": [row(3)],
        }),
        undefined,
        {
          queue: [{ ...queueRows[0] }],
          commandList: () => [command],
          held: replacing ? [11075, 11076] : [11075],
          trackFiles: { 11075: 6000, 11076: 6000 },
        },
      );
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const libraryTokens = references(
        inspection(
          await call(inspect, target.context, { source: "library_context", media: artist }),
        ),
      );
      const planned = await importAll(target, libraryTokens, "plan");
      const effects = planned.mutation?.requestedEffects ?? [];
      expect(effects.some(({ summary }) => summary.includes("track(s) 11075, 11076"))).toBe(
        replacing,
      );
      expect(target.context.state.downloadClaims.size).toBe(0);
      const tracked = references(await inspectDownload(target, 501));
      const apply = () =>
        call(execute, target.context, { mode: "apply", plan: planned.mutation?.plan });
      const move = () =>
        call(execute, target.context, { mode: "apply", candidates: tracked, importMode: "move" });
      const sibling = async (allowed: boolean) => {
        if (caller === "explicit") {
          const result = await move();
          if (allowed) expect(result.status).toBe("ok");
          else expect(onlyOutcome(result).error?.code).toBe("conflict");
        } else {
          const context = mediaContext(target);
          expect((await readStatus(context, album)).downloads).toMatchObject([
            { remedy: allowed ? "import" : "none" },
          ]);
          expect((await fixTitle(context, album)).downloads).toMatchObject([
            { action: allowed ? "import_started" : "none" },
          ]);
        }
      };

      if (first === "replacement") {
        expect((await apply()).status).toBe("ok");
        await sibling(false);
        expect(target.commands).toHaveLength(1);
        command.status = "completed";
        await sibling(true);
      } else {
        await sibling(true);
        if (replacing) {
          expect(onlyOutcome(await apply()).error?.code).toBe("conflict");
          expect(target.commands).toHaveLength(1);
          command.status = "completed";
        }
        expect((await apply()).status).toBe("ok");
      }
      expect(target.commands).toHaveLength(2);
    },
  );

  it.each(["lost", "missing", "mixed", "free"] as const)(
    "offers recovery for blocked sibling imports only when capacity cannot clear (%s)",
    async (condition) => {
      const claims = createDownloadClaims(condition === "mixed" || condition === "free" ? 2 : 1);
      const clock = createManualClock();
      const target = stub(
        byDownload({
          "example-download-1": [row(3)],
          library: [{ ...row(6, { album: 65, release: 205, tracks: [11076] }), downloadId: null }],
        }),
        { ...createWorkflowState({ clock }), downloadClaims: claims },
        {
          queue: [{ ...queueRows[0] }],
          command: condition === "missing" ? "accepted" : "lost",
        },
      );
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = references(
        inspection(
          await call(inspect, target.context, { source: "library_context", media: artist }),
        ),
      );
      await importAll(target, tokens);
      if (condition === "mixed") claims.tryClaim("lidarr\u0000id:active");
      const next = references(await inspectDownload(target, 501));
      const status = await readStatus(mediaContext(target), album);
      if (condition === "free") {
        expect(status.warnings.join(" ")).not.toContain("restart");
        expect(status.downloads).toMatchObject([{ remedy: "import" }]);
        return;
      }
      const retry = await importAll(target, next);
      const fixed = await fixTitle(mediaContext(target), album);
      expect(onlyOutcome(retry).error?.code).toBe("conflict");
      expect(fixed.errors.map(({ code }) => code)).toEqual(
        condition === "mixed" ? [] : ["conflict"],
      );
      for (const text of [
        status.warnings.join(" "),
        onlyOutcome(retry).error?.remediation ?? "",
        fixed.errors[0]?.remediation ?? "",
      ]) {
        if (condition === "mixed") expect(text).not.toContain("restart");
        else expect(text).toMatch(condition === "missing" ? missingCommandAdvice : /restart/i);
      }
      expect(target.commands).toHaveLength(1);
    },
  );

  it.each(["explicit", "media"])(
    "reclaims capacity from a missing command alongside an unanswered import (%s)",
    async (caller) => {
      const claims = createDownloadClaims(2);
      const clock = createManualClock();
      const queue: Row[] = [{ ...queueRows[0] }];
      const commands: Row[] = [];
      const target = stub(
        byDownload({
          "example-download-1": [row(3)],
          library: [{ ...row(6, { album: 65, release: 205, tracks: [11076] }), downloadId: null }],
        }),
        { ...createWorkflowState({ clock }), downloadClaims: claims },
        { queue, commandList: () => commands },
      );
      const lost = () => {
        const key = "lidarr\u0000id:unanswered";
        expect(claims.tryClaim(key)).toBe("claimed");
        expect(
          claims.tryClaimTargets(key, ["lidarr\u0000other-album"], ["lidarr\u0000imports"]),
        ).toBe(true);
        claims.markPending(key, {
          action: "import",
          application: "lidarr",
          kind: "album",
          mediaId: artistId,
          unitIds: [],
          attemptedAt: clock.now(),
        });
      };
      if (caller === "explicit") lost();
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = references(
        inspection(
          await call(inspect, target.context, { source: "library_context", media: artist }),
        ),
      );
      expect((await importAll(target, tokens)).status).toBe("ok");
      if (caller === "media") lost();
      const next = references(await inspectDownload(target, 501));
      const context = mediaContext(target);
      const status = () => readStatus(context, album);
      const fix = () => fixTitle(context, album);
      expect((await status()).warnings.join(" ")).toMatch(missingCommandAdvice);
      for (const error of [
        onlyOutcome(await importAll(target, next)).error,
        (await fix()).errors[0],
      ]) {
        expect(error).toMatchObject({
          code: "conflict",
          recoverable: true,
          remediation: expect.stringMatching(missingCommandAdvice),
        });
      }
      // A replacement, unlike another import, needs both holders to settle.
      queue[0] = failedDownload();
      expect((await status()).warnings.join(" ")).toMatch(/unanswered.*restart/i);
      expect((await fix()).errors[0]).toMatchObject({
        code: "conflict",
        recoverable: false,
        remediation: expect.stringMatching(/unanswered.*restart/i),
      });
      expect(target.requests.some((r) => r.startsWith("DELETE"))).toBe(false);
      expect(target.requests.filter((r) => r === "GET command/77")).toHaveLength(1);
      expect(target.commands).toHaveLength(1);
      queue[0] = { ...queueRows[0] };
      commands.push({ id: 77, name: "ManualImport", status: "completed" });
      clock.advance(60_000);
      if (caller === "explicit")
        expect((await importAll(target, next)).mutation?.receipt?.state).toBe("succeeded");
      else expect((await fix()).downloads).toMatchObject([{ action: "import_started" }]);
      expect(target.commands).toHaveLength(2);
      expect(claims.size).toBe(2);
      // The second command is now missing and also holds this download
      // directly. Its return still cannot release the replacement.
      queue[0] = failedDownload();
      expect((await status()).warnings.join(" ")).toMatch(/unanswered.*restart/i);
      expect((await fix()).errors[0]).toMatchObject({
        code: "conflict",
        recoverable: false,
        remediation: expect.stringMatching(/unanswered.*restart/i),
      });
      expect(target.requests.some((r) => r.startsWith("DELETE"))).toBe(false);
    },
  );

  it.each(["tracked", "library"])(
    "reserves each %s file across a remapping until the move finishes",
    async (source) => {
      const files = [row(1), row(2)];
      const command = { id: 77, name: "ManualImport", status: "started" };
      const target = stub(
        byDownload({ [source === "tracked" ? "example-download-1" : "library"]: files }),
        undefined,
        {
          commandList: () => [command],
          answer: (sent) =>
            redecide(files, sent).map((file, index) =>
              sent[index]?.albumId === 65
                ? { ...file, albumReleaseId: 205, tracks: [{ id: 11071 + index }] }
                : file,
            ),
        },
      );
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const other = await libraryReference(target.context, { view: "albums", artist }, 65);
      const original =
        source === "tracked"
          ? await inspectDownload(target, 501)
          : inspection(
              await call(inspect, target.context, { source: "library_context", media: artist }),
            );
      const remapped = inspection(
        await call(inspect, target.context, {
          source: "candidate_reprocess",
          candidate: original.candidates[0]?.reference,
          mapping: { album: other },
        }),
      );
      const move = (result: Inspection) =>
        call(execute, target.context, {
          mode: "apply",
          importMode: "move",
          candidates: references(result),
        });
      expect((await move(original)).status).toBe("ok");
      expect(onlyOutcome(await move(remapped)).error?.code).toBe("conflict");
      expect(target.commands).toHaveLength(1);
      command.status = "completed";
      expect((await move(remapped)).status).toBe("ok");
      expect(target.commands).toHaveLength(2);
    },
  );

  it.each(["explicit", "fix"])(
    "guards the same file across queue and library path aliases (%s first)",
    async (first) => {
      const library = {
        ...row(6, { album: 65, release: 205, tracks: [11076] }),
        path: "/media/example/old/../example-download-1/./ΟΣ.flac",
      };
      const target = stub(
        byDownload({
          "example-download-1": [{ ...row(3), path: "/media/example/example-download-1/οσ.flac" }],
          library: [library],
        }),
        undefined,
        {
          queue: [{ ...queueRows[0] }],
          commandList: () => [{ id: 77, name: "ManualImport", status: "started" }],
        },
      );
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = references(
        inspection(
          await call(inspect, target.context, { source: "library_context", media: artist }),
        ),
      );
      const fix = () => fixTitle(mediaContext(target), album);
      if (first === "explicit") {
        expect((await importAll(target, tokens)).status).toBe("ok");
        expect((await readStatus(mediaContext(target), album)).downloads).toMatchObject([
          { remedy: "none" },
        ]);
        expect((await fix()).downloads).toMatchObject([{ action: "none" }]);
      } else {
        expect((await fix()).downloads).toMatchObject([{ action: "import_started" }]);
        expect(onlyOutcome(await importAll(target, tokens)).error?.code).toBe("conflict");
      }
      expect(target.commands).toHaveLength(1);
    },
  );

  it.each(["missing", "lost"])(
    "explains a file reserved by a sibling album with a %s command reply",
    async (reply) => {
      const target = stub(
        byDownload({
          "example-download-1": [row(3)],
          library: [
            {
              ...row(6, { album: 65, release: 205, tracks: [11076] }),
              downloadId: null,
              path: "/media/example/example-download-1/EXAMPLE-3.flac",
            },
          ],
        }),
        undefined,
        { queue: [{ ...queueRows[0] }], command: reply === "lost" ? "lost" : "accepted" },
      );
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = references(
        inspection(
          await call(inspect, target.context, { source: "library_context", media: artist }),
        ),
      );
      expect((await importAll(target, tokens)).status).toBe(reply === "lost" ? "error" : "ok");
      const status = await readStatus(mediaContext(target), album);
      const result = await fixTitle(mediaContext(target), album);
      const advice = reply === "missing" ? missingCommandAdvice : /unanswered.*restart/i;
      expect(status.warnings.join(" ")).toMatch(advice);
      expect(result.errors).toMatchObject([
        {
          code: "conflict",
          recoverable: reply === "missing",
          remediation: expect.stringMatching(advice),
        },
      ]);
      expect(result.downloads).toMatchObject([
        { action: "none", reason: status.downloads?.[0]?.reason },
      ]);
      expect(JSON.stringify([status, result])).not.toMatch(/example-download-1|EXAMPLE-3\.flac/i);
      expect(target.commands).toHaveLength(1);
    },
  );

  it.each(["running", "lost", "missing"] as const)(
    "keeps a fix moving past ten files reserved by a sibling album (%s)",
    async (reply) => {
      const blocked = Array.from({ length: 10 }, (_, i) => ({
        ...queueRows[0],
        id: 600 + i,
        downloadId: `blocked-${String(i)}`,
      }));
      const grouped = [730, 731].map((id) => ({
        ...queueRows[0],
        id,
        downloadId: "multi",
      }));
      const queue: Row[] = [...blocked.slice(0, 2), ...grouped, ...blocked.slice(2)];
      const sources: Record<string, readonly Row[]> = {
        library: [
          {
            ...row(6, { album: 65, release: 205, tracks: [11076] }),
            path: "/media/example/SHARED.flac",
            downloadId: null,
          },
        ],
        "example-download-1": [row(4)],
      };
      for (const { downloadId } of blocked) {
        sources[downloadId] = [
          { ...row(3, { download: downloadId }), path: "/media/example/shared.flac" },
        ];
      }
      let first = true;
      const target = stub(byDownload(sources), undefined, {
        queue,
        get command() {
          return first && reply === "lost" ? ("lost" as const) : ("accepted" as const);
        },
        commandList: () =>
          reply === "missing" ? [] : [{ id: 77, name: "ManualImport", status: "started" }],
      });
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = references(
        inspection(
          await call(inspect, target.context, { source: "library_context", media: artist }),
        ),
      );
      expect((await importAll(target, tokens)).status).toBe(reply === "lost" ? "error" : "ok");
      first = false;
      const fix = () => fixTitle(mediaContext(target), album);
      const held = { action: "none", reason: downloadReasons.sourceInUse };
      const multiple = { action: "none", reason: downloadReasons.severalEntries };
      const verifyRecovery = (result: Awaited<ReturnType<typeof fix>>) => {
        if (reply === "running") expect(result.errors).toEqual([]);
        else
          expect(result.errors).toMatchObject([
            {
              code: "conflict",
              recoverable: reply === "missing",
              remediation: expect.stringMatching(
                reply === "missing" ? missingCommandAdvice : /unanswered.*restart/i,
              ),
            },
          ]);
      };

      // Nine ordinary refusals plus one grouped download fill the report.
      // Recovery for the skipped file holds must still be visible.
      const beforeFailures = queue.length;
      queue.push(
        ...Array.from({ length: 9 }, (_, i) => ({
          ...queueRows[0],
          id: 800 + i,
          downloadId: `failed-${String(i)}`,
          trackedDownloadState: "importFailed",
        })),
        { ...queueRows[0] },
      );
      const full = await fix();
      expect(full.remaining).toBe(1);
      expect(full.downloads).toMatchObject([
        multiple,
        ...Array.from({ length: 9 }, () => ({
          action: "none",
          reason: downloadReasons.importFailed,
        })),
      ]);
      verifyRecovery(full);
      expect(target.commands).toHaveLength(1);

      queue.splice(beforeFailures, 9);
      const result = await fix();
      expect(result.remaining).toBe(0);
      expect(result.downloads).toMatchObject([
        held,
        held,
        multiple,
        ...Array.from({ length: 6 }, () => held),
        { action: "import_started" },
      ]);
      verifyRecovery(result);
      expect(target.commands).toHaveLength(2);
      expect(target.commands[1]).toMatchObject({ files: [{ path: row(4).path }] });
      expect(target.requests.some((request) => request.startsWith("DELETE"))).toBe(false);
    },
  );

  it.each([
    "running",
    "lost",
    "missing",
    "new owner",
    "new entry",
    "completed pass",
    "abandoned pass",
    "concurrent retry",
  ] as const)(
    "bounds fresh checks and resumes past held files on a long queue (%s)",
    async (reply) => {
      const queue: Row[] = [];
      const files = (download: string) => ({
        ...row(3, { download }),
        path: "/media/example/shared.flac",
      });
      const sources: Record<string, readonly Row[]> = {
        library: [
          {
            ...row(6, { album: 65, release: 205, tracks: [11076] }),
            path: "/media/example/shared.FLAC",
            downloadId: null,
          },
        ],
        "example-download-1": [row(4)],
      };
      for (let i = 0; i < 42; i++) {
        const download = `blocked-${String(i)}`;
        queue.push({ ...queueRows[0], id: 600 + i, downloadId: download });
        sources[download] = [files(download)];
      }
      queue.push({ ...queueRows[0] });
      const commands: Row[] =
        reply === "missing" ? [] : [{ id: 77, name: "ManualImport", status: "started" }];
      const clock = createManualClock();
      let lost = reply === "lost";
      let overlap = false;
      let concurrent: number | undefined;
      const target = stub(byDownload(sources), createWorkflowState({ clock }), {
        queue,
        onReprocess: async () => {
          if (!overlap) return;
          overlap = false;
          // The outer fix holds the album here. A concurrent fix cannot
          // check any more files and must not discard the previous progress.
          concurrent = (await fixTitle(mediaContext(target), album)).remaining;
        },
        get command(): "lost" | "accepted" {
          return lost ? "lost" : "accepted";
        },
        commandList: () => commands,
      });
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = references(
        inspection(
          await call(inspect, target.context, { source: "library_context", media: artist }),
        ),
      );
      expect((await importAll(target, tokens)).status).toBe(lost ? "error" : "ok");
      lost = false;

      const fix = async (remaining: number) => {
        const before = target.requests.length;
        const reprocessed = target.reprocessed.length;
        const result = await fixTitle(mediaContext(target), album);
        expect(target.reprocessed.length - reprocessed).toBeLessThanOrEqual(22);
        expect(
          target.requests.slice(before).filter((r) => r.startsWith("GET queue/details")).length,
        ).toBeLessThanOrEqual(70);
        expect(result.remaining).toBe(remaining);
        expect(result.downloads).toHaveLength(10);
        if (reply !== "missing" && reply !== "lost") expect(result.errors).toEqual([]);
        else
          expect(result.errors[0]).toMatchObject({
            code: "conflict",
            remediation: expect.stringMatching(
              reply === "lost" ? /unanswered.*restart/i : missingCommandAdvice,
            ),
          });
        return result;
      };
      await fix(23);
      expect(target.commands).toHaveLength(1);
      if (
        reply === "new owner" ||
        reply === "new entry" ||
        reply === "completed pass" ||
        reply === "abandoned pass"
      ) {
        if (reply === "new owner") {
          const claims = target.context.state.downloadClaims;
          const owner = claims.pending()[0]?.[0];
          if (!owner) throw new Error("Expected an album import reservation");
          claims.release(owner);
          expect(claims.tryClaim(owner)).toBe("claimed");
        } else {
          if (reply === "new entry") queue[0] = { ...queue[0], id: 910 };
          else if (reply === "abandoned pass") clock.advance(3_600_000);
          else {
            queue.splice(20);
            await fix(0);
            expect(target.commands).toHaveLength(1);
          }
          // Even with a live blocker a different entry or another pass
          // must see the new file before acting.
          sources["blocked-0"] = [row(3, { download: "blocked-0" })];
        }
        const fresh = await fix(0);
        expect(fresh.downloads?.[0]?.action).toBe("import_started");
        expect(target.commands[1]).toMatchObject({
          files: [{ path: sources["blocked-0"]?.[0]?.path }],
        });
        return;
      }
      const before = target.reprocessed.length;
      const status = await readStatus(mediaContext(target), album);
      expect(status.downloads).toHaveLength(10);
      expect(status.downloads?.every(({ remedy }) => remedy === "none")).toBe(true);
      expect(target.reprocessed).toHaveLength(before);
      if (reply === "lost" || reply === "missing") {
        expect(status.warnings.join(" ")).toMatch(
          reply === "lost" ? /unanswered.*restart/i : missingCommandAdvice,
        );
      }
      overlap = reply === "concurrent retry";
      await fix(3);
      if (reply === "concurrent retry") expect(concurrent).toBe(0);
      expect(target.commands).toHaveLength(1);
      const last = await fix(0);
      expect(last.downloads?.at(-1)?.action).toBe("import_started");
      expect(target.commands).toHaveLength(2);
      expect(target.commands[1]).toMatchObject({ files: [{ path: row(4).path }] });
    },
  );

  it.each([
    "other album",
    "duplicate id",
    "incomplete",
    "second command missing",
    "second request unanswered",
  ] as const)(
    "checks cached holds against the whole queue and every blocking claim (%s)",
    async (change) => {
      const queue: Row[] = Array.from({ length: 10 }, (_, i) => ({
        ...queueRows[0],
        id: 501 + i,
        downloadId: `example-${i}`,
      }));
      const target = stub(byDownload({}), undefined, {
        queue,
        queueTotal: () => queue.length + (change === "incomplete" ? 1 : 0),
        commandList: () => [{ id: 77, name: "ManualImport", status: "started" }],
      });
      const context = mediaContext(target);
      const client = context.registry.adapter("lidarr")?.client;
      if (!client) throw new Error("Expected a Lidarr adapter");
      const rows = await readQueueForMedia(client, artistId, profileFor("lidarr"), "summary");
      const downloads = groupDownloads(rows.items, rows.verbatimIdentities);
      const files = ["77", "78"];
      for (const commandId of files) {
        const owner = `lidarr\u0000sibling-${commandId}`;
        context.claims.tryClaim(owner);
        context.claims.tryClaimTargets(owner, [commandId]);
        if (commandId === "78" && change === "second request unanswered") continue;
        context.claims.markPending(owner, {
          action: "import",
          application: "lidarr",
          kind: "album",
          mediaId: artistId,
          unitIds: [],
          attemptedAt: context.clock.now(),
          commandId,
        });
      }
      const pass: FileHold[] = [];
      for (const download of downloads) rememberFileHold(context, pass, download, files, []);
      finishFileChecks(context, pass, true);
      if (change === "second request unanswered") {
        context.claims.markPending("lidarr\u0000sibling-78", {
          action: "import",
          application: "lidarr",
          kind: "album",
          mediaId: artistId,
          unitIds: [],
          attemptedAt: context.clock.now(),
        });
      }
      if (change === "other album" || change === "duplicate id") {
        queue.push(
          ...queue.map((entry, i) => ({
            ...entry,
            albumId: 65,
            artistId: 7,
            ...(change === "other album" ? { id: 900 + i } : { downloadId: `other-${i}` }),
          })),
        );
      }
      const status = await readStatus(context, album);
      const fixed = await fixTitle(context, album);
      if (change === "second command missing" || change === "second request unanswered") {
        const advice =
          change === "second command missing" ? missingCommandAdvice : /unanswered.*restart/i;
        expect(status.warnings.join(" ")).toMatch(advice);
        expect(fixed.errors[0]).toMatchObject({
          code: "conflict",
          remediation: expect.stringMatching(advice),
        });
      } else {
        const reason =
          change === "incomplete" ? downloadReasons.extentUnread : downloadReasons.severalEntries;
        expect(status.downloads?.map((d) => d.reason)).toEqual(Array(10).fill(reason));
        expect(fixed.downloads?.map((d) => d.reason)).toEqual(Array(10).fill(reason));
        expect(status.warnings.join(" ")).not.toMatch(/restart/i);
        expect(fixed.errors).toEqual([]);
      }
      expect(target.requests.filter((r) => r.startsWith("GET queue?"))).toHaveLength(2);
      expect(target.reprocessed).toEqual([]);
      expect(target.commands).toEqual([]);
    },
  );

  const wholeEntry = () => undefined;

  it.each([
    "older first",
    "newer first",
    "successful scan",
    "status",
    "concurrent completion",
  ] as const)(
    "retains the last file observation regardless of publication order (%s)",
    async (order) => {
      const context = mediaContext(
        stub(byDownload({}), undefined, { queue: [{ ...queueRows[0] }] }),
      );
      const client = context.registry.adapter("lidarr")?.client;
      if (!client) throw new Error("Expected a Lidarr adapter");
      const rows = await readQueueForMedia(client, artistId, profileFor("lidarr"), "summary");
      const [download] = groupDownloads(rows.items, rows.verbatimIdentities);
      if (!download) throw new Error("Expected one download");
      const observe = (file: string) => {
        const owner = `lidarr\u0000${file}`;
        context.claims.tryClaim(owner);
        context.claims.tryClaimTargets(owner, [file]);
        const pass: FileHold[] = [];
        rememberFileHold(context, pass, download, [file], []);
        return pass;
      };
      const older = observe("old");
      if (order === "successful scan") {
        rememberFileHold(context, [], download, ["available"], []);
        finishFileChecks(context, older, true);
        expect(downloadConflict(context, download, wholeEntry)).toBeUndefined();
        return;
      }
      if (order === "status") {
        rememberFileHold(context, undefined, download, ["old"], []);
        finishFileChecks(context, older, true);
        expect(downloadConflict(context, download, wholeEntry)).toBeDefined();
        return;
      }
      if (order === "concurrent completion") {
        finishFileChecks(context, older, true);
        const completed: FileHold[] = [];
        const continuing: FileHold[] = [];
        downloadConflict(context, download, wholeEntry, completed);
        downloadConflict(context, download, wholeEntry, continuing);
        finishFileChecks(context, completed, false);
        expect(downloadConflict(context, download, wholeEntry)).toBeUndefined();
        finishFileChecks(context, continuing, true);
        expect(downloadConflict(context, download, wholeEntry)).toBeDefined();
        return;
      }
      const newer = observe("new");
      for (const pass of order === "older first" ? [older, newer] : [newer, older]) {
        finishFileChecks(context, pass, true);
      }
      context.claims.release("lidarr\u0000old");
      expect(downloadConflict(context, download, wholeEntry)).toBeDefined();
    },
  );

  it("bounds file holds to one queue per workflow and leaves newer observations intact", async () => {
    const context = mediaContext(stub(byDownload({}), undefined, { queue: [{ ...queueRows[0] }] }));
    const client = context.registry.adapter("lidarr")?.client;
    if (!client) throw new Error("Expected a Lidarr adapter");
    const rows = await readQueueForMedia(client, artistId, profileFor("lidarr"), "summary");
    const [download] = groupDownloads(rows.items, rows.verbatimIdentities);
    const row = download?.rows[0];
    if (!row || !download) throw new Error("Expected one download");
    const entry = (queueItemId: number): Download => ({
      ...download,
      rows: [{ ...row, context: { ...row.context, queueItemId } }],
    });
    const { claims } = context;
    const owner = "lidarr\u0000sibling";
    claims.tryClaim(owner);
    claims.tryClaimTargets(owner, ["file"]);
    const pass: FileHold[] = [];
    for (let id = 1; id <= defaultScanLimit; id++) {
      rememberFileHold(context, pass, entry(id), ["file"], []);
    }
    finishFileChecks(context, pass, true);
    expect(downloadConflict(context, entry(1), wholeEntry)).toBeDefined();
    const next: FileHold[] = [];
    rememberFileHold(context, next, entry(defaultScanLimit + 1), ["file"], []);
    finishFileChecks(context, next, true);
    expect(downloadConflict(context, entry(1), wholeEntry)).toBeUndefined();
    expect(downloadConflict(context, entry(2), wholeEntry)).toBeDefined();
    expect(
      downloadConflict(mediaContext(stub(byDownload({}))), entry(2), wholeEntry),
    ).toBeUndefined();
    expect(
      downloadConflict(context, { ...entry(2), verbatimIdentity: "changed" }, wholeEntry),
    ).toBeUndefined();
    const older: FileHold[] = [];
    const newer: FileHold[] = [];
    downloadConflict(context, entry(2), wholeEntry, older);
    downloadConflict(context, entry(2), wholeEntry, newer);
    finishFileChecks(context, newer, true);
    finishFileChecks(context, older, false);
    expect(downloadConflict(context, entry(2), wholeEntry)).toBeDefined();

    // A slower interrupted pass must not overwrite a newer reservation
    // seen on a fresh scan of the same entry.
    const second = "lidarr\u0000new";
    claims.tryClaim(second);
    claims.tryClaimTargets(second, ["other-file"]);
    const fresh: FileHold[] = [];
    rememberFileHold(context, fresh, entry(1), ["other-file"], []);
    finishFileChecks(context, fresh, true);
    finishFileChecks(context, pass.slice(0, 1), true);
    claims.release(owner);
    expect(downloadConflict(context, entry(1), wholeEntry)).toBeDefined();
    expect(downloadConflict(context, entry(2), wholeEntry)).toBeUndefined();
  });

  it("keeps the same source reserved through the last sibling import", async () => {
    const files = [row(1), row(6, { album: 65, release: 205, tracks: [11076] })];
    const commands = [77, 78].map((id) => ({ id, name: "ManualImport", status: "queued" }));
    let resume!: () => void;
    const both = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      queue: [failedDownload()],
      onCommand: async () => {
        if (target.commands.length === 2) resume();
        await both;
      },
      commandList: () => commands,
    });
    const [a, b] = references(await inspectDownload(target, 501));
    const results = await Promise.all([importAll(target, [a]), importAll(target, [b])]);
    expect(results.map((result) => result.status)).toEqual(["ok", "ok"]);
    expect(target.commands).toHaveLength(2);
    expect(
      target.context.state.downloadClaims
        .pending()
        .map(([, claim]) => claim.commandId)
        .sort(),
    ).toEqual(["77", "78"]);
    const [first, second] = commands;
    if (!first || !second) throw new Error("Expected two commands");
    first.status = "completed";
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "none" },
    ]);
    expect(target.context.state.downloadClaims.size).toBe(1);
    second.status = "completed";
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "replaced" },
    ]);
    expect(target.context.state.downloadClaims.size).toBe(0);
  });

  it("keeps an unanswered replacement exclusive against an explicit import", async () => {
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      queue: [failedDownload()],
      loseDelete: true,
    });
    const tokens = references(await inspectDownload(target, 501));
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "none" },
    ]);
    expect(onlyOutcome(await importAll(target, tokens)).error?.code).toBe("conflict");
    expect(target.commands).toHaveLength(0);
    expect(target.context.state.downloadClaims.size).toBe(1);
  });

  it("excludes explicit imports from an album a fix is already importing", async () => {
    const queue = [{ ...queueRows[0] }];
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      queue,
      commandList: () => [{ id: 77, name: "ManualImport", status: "started" }],
    });
    const tokens = references(await inspectDownload(target, 501));
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "import_started" },
    ]);
    expect(onlyOutcome(await importAll(target, tokens)).error?.code).toBe("conflict");
    expect(target.commands).toHaveLength(1);
    expect(target.context.state.downloadClaims.size).toBe(1);
  });

  it.each(["lost", "failed", "accepted"] as const)(
    "explains an inaccessible library import blocking the requested album at capacity (%s)",
    async (command) => {
      const clock = createManualClock();
      const claims = createDownloadClaims(1);
      const queue: Row[] = [{ ...queueRows[0] }];
      const commands: Row[] = [];
      const target = stub(
        byDownload({
          library: [{ ...row(3), downloadId: null }],
          "example-download-1": [row(4)],
        }),
        { ...createWorkflowState({ clock }), downloadClaims: claims },
        {
          command,
          commandList: () => commands,
          queue,
        },
      );
      const artist = await libraryReference(target.context, { view: "artists" }, artistId);
      const tokens = async () =>
        references(
          inspection(
            await call(inspect, target.context, { source: "library_context", media: artist }),
          ),
        );
      const initial = await importAll(target, await tokens());
      expect(initial.status).toBe(command === "accepted" ? "ok" : "error");
      clock.advance(uncertainCommandWindowMs);
      const context = mediaContext(target);
      const status = () => readStatus(context, album);
      const fix = () => fixTitle(context, album);
      const advice = command === "accepted" ? missingCommandAdvice : /restart/i;
      const refusal = { code: "conflict", remediation: expect.stringMatching(advice) };
      expect((await status()).warnings.join(" ")).toMatch(advice);
      expect((await fix()).errors[0]).toMatchObject(refusal);
      const retry = await importAll(target, await tokens());
      expect(onlyOutcome(retry).error).toMatchObject(refusal);
      queue[0] = failedDownload();
      expect((await status()).warnings.join(" ")).toMatch(advice);
      expect((await fix()).errors[0]).toMatchObject(refusal);
      expect(target.requests.some((r) => r.startsWith("DELETE"))).toBe(false);
      expect(target.commands).toHaveLength(1);
      if (command === "accepted") {
        expect(target.requests.filter((r) => r === "GET command/77")).toHaveLength(1);
        commands.push({ id: 77, name: "ManualImport", status: "started" });
        clock.advance(60_000);
        expect((await status()).warnings.join(" ")).not.toContain("restart");
        expect((await fix()).downloads).toMatchObject([{ action: "none" }]);
        commands[0] = { id: 77, name: "ManualImport", status: "completed" };
        expect((await fix()).downloads).toMatchObject([{ action: "replaced" }]);
        expect(claims.size).toBe(0);
      } else {
        expect(target.requests.some((r) => r.startsWith("GET command"))).toBe(false);
        expect(claims.size).toBe(1);
      }
    },
  );

  it("refreshes a new capacity holder if the original album claim was released during a targeted read", async () => {
    const claims = createDownloadClaims(1);
    const clock = createManualClock();
    let switched = false;
    const target = stub(
      byDownload({ "example-download-1": [row(3)] }),
      { ...createWorkflowState({ clock }), downloadClaims: claims },
      {
        commandList: () => {
          if (!switched) {
            switched = true;
            const [entry] = claims.pending();
            if (entry?.[1].action !== "import") throw new Error("expected a pending import");
            claims.releasePending(entry[0], entry[1]);
            const sibling = "lidarr\u0000id:other";
            claims.tryClaim(sibling);
            claims.markPending(sibling, { ...entry[1], commandId: "78" });
          }
          return [{ id: 77, name: "ManualImport", status: "completed" }];
        },
      },
    );
    const tokens = async () => references(await inspectDownload(target, 501));
    expect((await importAll(target, await tokens())).status).toBe("ok");
    const blocked = await importAll(target, await tokens());
    expect(onlyOutcome(blocked).error).toMatchObject({
      code: "conflict",
      remediation: expect.stringMatching(missingCommandAdvice),
    });
    expect(target.requests.filter((route) => route.startsWith("GET command/"))).toEqual([
      "GET command/77",
      "GET command/78",
    ]);
    expect(claims.pending().map(([, claim]) => claim.commandId)).toEqual(["78"]);
    expect(target.commands).toHaveLength(1);
  });

  it("refreshes an unrelated import at capacity and reuses its slot only after completion", async () => {
    const claims = createDownloadClaims(1);
    const command = { id: 77, name: "ManualImport", status: "started" };
    const target = stub(
      byDownload({
        "example-download-1": [row(3)],
        "example-download-2": [
          row(6, { album: 65, release: 205, tracks: [11076], download: "example-download-2" }),
        ],
      }),
      { ...createWorkflowState(), downloadClaims: claims },
      {
        queue: [{ ...queueRows[0] }, { ...queueRows[3], albumId: 65 }],
        commandList: () => [command],
      },
    );
    const first = references(await inspectDownload(target, 501));
    const next = references(await inspectDownload(target, 504));
    expect((await importAll(target, first)).status).toBe("ok");
    const reads = () => target.requests.filter((request) => request.startsWith("GET command"));
    expect(reads()).toEqual([]);

    const refused = await importAll(target, next);
    expect(onlyOutcome(refused).error?.code).toBe("conflict");
    expect(refused.mutation?.receipt?.state).toBe("failed");
    expect(reads()).toEqual(["GET command/77"]);
    expect(target.commands).toHaveLength(1);
    expect(claims.pending().map(([, claim]) => claim.commandId)).toEqual(["77"]);

    command.status = "completed";
    expect((await importAll(target, next)).status).toBe("ok");
    expect(reads()).toEqual(["GET command/77", "GET command/77"]);
    expect(target.commands).toHaveLength(2);
    expect(claims.pending().map(([, claim]) => claim.commandId)).toEqual(["78"]);
  });

  it.each([false, true])(
    "refreshes a completed fix holding another album's source (destination also held: %s)",
    async (alsoHeld) => {
      const files = [row(3)];
      const sibling = { album: 65, release: 205, tracks: [11076] };
      const queue: Row[] = [{ ...queueRows[0] }];
      const commands = [77, 78].map((id) => ({ id, name: "ManualImport", status: "started" }));
      const target = stub(
        byDownload({
          "example-download-1": files,
          "example-download-2": [row(6, { ...sibling, download: "example-download-2" })],
        }),
        undefined,
        { queue, commandList: () => commands },
      );
      expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
        { action: "import_started" },
      ]);
      if (alsoHeld) {
        queue.push({ ...queueRows[3], albumId: 65 });
        const previous = references(await inspectDownload(target, 504));
        expect((await importAll(target, previous)).status).toBe("ok");
      }
      files[0] = row(6, sibling);
      queue[0] = { ...queueRows[0], albumId: 65 };
      const next = references(await inspectDownload(target, 501));
      expect(onlyOutcome(await importAll(target, next)).error?.code).toBe("conflict");
      for (const command of commands) command.status = "completed";
      const before = target.requests.length;
      expect((await importAll(target, next)).status).toBe("ok");
      expect(target.requests.slice(before).filter((r) => r.startsWith("GET command/"))).toEqual(
        alsoHeld ? ["GET command/77", "GET command/78"] : ["GET command/77"],
      );
      expect(target.context.state.downloadClaims.size).toBe(1);
    },
  );

  it.each([{ id: 65 }, { artistId: 18 }])(
    "checks the reserved album and artist after waiting for a competing command (%j)",
    async (drift) => {
      let changed = false;
      const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
        albumIdentity: () => (changed ? drift : {}),
        commandList: () => {
          changed = true;
          return [{ id: 77, status: "completed" }];
        },
      });
      const first = references(await inspectDownload(target, 501));
      expect((await importAll(target, first)).status).toBe("ok");
      const second = references(await inspectDownload(target, 501));
      expect((await importAll(target, second)).status).toBe("error");
      expect(changed).toBe(true);
      expect(target.commands).toHaveLength(1);
      expect(target.context.state.downloadClaims.size).toBe(0);
    },
  );

  it("retains an unreadable import success across failed or truncated command reads and admits a new inspection after completion", async () => {
    const clock = createManualClock();
    const state = createWorkflowState({ clock });
    let commands: Row[] = [{ id: 77, name: "ManualImport", status: "queued" }];
    let answer: "unreadable" | "accepted" = "unreadable";
    const options: StubOptions = {
      onCommand: async () => {
        clock.advance(uncertainCommandWindowMs);
      },
      get command() {
        return answer;
      },
      commandList: () => commands,
    };
    const target = stub(byDownload({ "example-download-1": [row(3), row(4)] }), state, options);
    const lost = await importAll(target, references(await inspectDownload(target, 501)));
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    answer = "accepted";
    const next = references(await inspectDownload(target, 501));
    const retry = () => importAll(target, next);
    clock.set(clock.now() + uncertainCommandWindowMs);
    expect(onlyOutcome(await retry()).error?.code).toBe("conflict");
    expect(target.requests.some((r) => r.startsWith("GET command"))).toBe(false);
    clock.advance(uncertainCommandWindowMs);
    expect(onlyOutcome(await retry()).error?.code).toBe("conflict");
    commands = [{ id: "invalid" }];
    expect(onlyOutcome(await retry()).error?.code).toBe("conflict");
    commands = Array.from({ length: defaultScanLimit + 1 }, (_, i) => ({
      id: i + 1,
      name: "ManualImport",
      status: "completed",
    }));
    expect(onlyOutcome(await retry()).error?.code).toBe("conflict");
    expect(target.commands).toHaveLength(1);
    commands = [{ id: 77, name: "ManualImport", status: "failed" }];
    expect((await retry()).status).toBe("ok");
    expect(target.commands).toHaveLength(2);
  });

  it("imports the missing tracks of a partly held album without the library's own", async () => {
    const download = [row(3), row(4), row(5)];
    const held = [row(1, { context: true }), row(2, { context: true })];
    const target = stub(byDownload({ "example-download-1": [...download, ...held] }));
    const scanned = await inspectDownload(target, 501);

    const applied = onlyOutcome(await importAll(target, references(scanned)));
    expect(applied.status).toBe("ok");

    // Every reprocess — the precondition's, and the sender's own immediately
    // before the command — and the command carry tracks 3 to 5 and nothing of
    // the library's, whose rows the reprocess answers with beside them.
    expect(target.reprocessed).toHaveLength(2);
    for (const sent of target.reprocessed) {
      expect(sent.map((element) => element.trackIds)).toEqual([[1073], [1074], [1075]]);
    }
    expect(target.commands).toHaveLength(1);
    const command = target.commands[0] as Row & { files: Row[] };
    expect(command).toMatchObject({
      name: "ManualImport",
      importMode: "auto",
      replaceExistingFiles: false,
    });
    expect(command.files.map((file) => file.trackIds)).toEqual([[1073], [1074], [1075]]);
    for (const file of command.files) {
      expect(file).toMatchObject({
        artistId,
        albumId,
        albumReleaseId: 105,
        downloadId: "example-download-1",
        replaceExistingFiles: false,
        disableReleaseSwitching: false,
        additionalFile: false,
        quality: row(3).quality,
      });
    }
    // Exactly what was validated is what was imported.
    expect(command.files).toEqual(target.reprocessed[1]);
    expect(JSON.stringify(target.commands)).not.toContain('"replaceExistingFiles":true');
  });

  it("discloses every effect the import may have before anything is sent", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      held: [1072],
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const planned = await importAll(target, references(scanned), "plan");
    const summaries = (planned.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
    expect(summaries.join("\n")).toContain("may switch its selected release to release 105");
    expect(summaries.join("\n")).toContain("may rewrite the imported files' audio tags");
    expect(summaries.join("\n")).toContain(
      "replaces the file the library already holds for track(s) 1072",
    );
    expect(summaries.join("\n")).toContain("may consume the source");
    // A plan reprocesses to validate, and sends no command.
    expect(writesSince(target, before)).toEqual(["POST manualimport"]);

    const applied = await call(execute, target.context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(target.commands).toHaveLength(1);
  });

  it("refuses an apply as a stale plan when a track the album holds has changed", async () => {
    const held: number[] = [];
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      held,
    });
    const scanned = await inspectDownload(target, 501);
    const planned = await importAll(target, references(scanned), "plan");
    held.push(1071);

    const applied = await call(execute, target.context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending no command, when the fresh reprocess returns other tracks for any row", async () => {
    const files = [row(1), row(2)];
    let changed = false;
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      answer: (sent) =>
        changed
          ? redecide(files, sent).map((answer, index) =>
              index === 1 ? { ...answer, tracks: [{ id: 1079 }] } : answer,
            )
          : undefined,
    });
    const scanned = await inspectDownload(target, 501);
    changed = true;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("conflict");
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending no command, when the fresh reprocess returns another release", async () => {
    const files = [row(1), row(2)];
    let changed = false;
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      answer: (sent) =>
        changed
          ? redecide(files, sent).map((answer) => ({ ...answer, albumReleaseId: 106 }))
          : undefined,
    });
    const scanned = await inspectDownload(target, 501);
    changed = true;

    expect(onlyOutcome(await importAll(target, references(scanned))).error?.code).toBe("conflict");
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending nothing, a selection that leaves out a candidate of the album", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }));
    const [first] = (await inspectDownload(target, 501)).candidates;
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, [first?.reference]));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(outcome.error?.message).toContain("leaves out");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, an album whose files name two releases", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2, { release: 106 })] }));
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.message).toContain("more than one release");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, an album drawn from two downloads or a download and the library", async () => {
    const target = stub(
      byDownload({
        "example-download-1": [row(1)],
        "example-download-2": [row(2, { download: "example-download-2" })],
        library: [row(3, { download: "example-artist" })],
      }),
    );
    const one = await inspectDownload(target, 501);
    const other = await inspectDownload(target, 504);
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const library = inspection(
      await call(inspect, target.context, { source: "library_context", media: artist }),
    );
    const before = target.requests.length;

    for (const selection of [
      [...references(one), ...references(other)],
      [...references(one), ...references(library)],
    ]) {
      const outcome = onlyOutcome(await importAll(target, selection));
      expect(outcome.error?.code).toBe("conflict");
      expect(outcome.error?.message).toContain("more than one source");
    }
    expect(writesSince(target, before)).toEqual([]);
    // A group from one download, or from the library alone, is not refused on
    // that account.
    expect(onlyOutcome(await importAll(target, references(library))).status).toBe("ok");
  });

  it("imports one album inspected through two queue rows of its download as one group", async () => {
    const files = [row(1), row(2), row(6, { album: 65, release: 205 })];
    const target = stub(byDownload({ "example-download-1": files }));
    const [a] = (await inspectDownload(target, 501)).candidates;
    const [, b] = (await inspectDownload(target, 505)).candidates;

    const outcome = onlyOutcome(await importAll(target, [a?.reference, b?.reference]));
    expect(outcome.error).toBeUndefined();
    // Reprocessed as one group, exactly as the command carries it, once to plan
    // and once immediately before the command.
    expect(target.reprocessed.map((sent) => sent.map((element) => element.albumId))).toEqual([
      [albumId, albumId],
      [albumId, albumId],
    ]);
    expect((target.commands[0]?.files as Row[]).map((file) => file.albumId)).toEqual([
      albumId,
      albumId,
    ]);
  });

  it("refuses, sending nothing, a selection that spans two albums", async () => {
    const target = stub(
      byDownload({ "example-download-1": [row(1), row(6, { album: 65, release: 205 })] }),
    );
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(outcome.error?.message).toContain("one album");
    expect(sentSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, an album of more files than one import names", async () => {
    const files = Array.from({ length: 51 }, (_, index) => row(index + 1));
    const target = stub(byDownload({ "example-download-1": files }));
    const scanned = await inspectDownload(target, 501, 50);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(outcome.error?.message).toContain("more than 50");
    expect(outcome.error?.remediation).toBe(importByHand);
    expect(outcome.error?.recoverable).toBe(false);
    expect(sentSince(target, before)).toEqual([]);
  });

  it("refuses a tracked candidate whose download names no id, before anything is sent", async () => {
    const queue = queueRows.map((entry) =>
      entry.id === 501 ? { ...entry, downloadId: undefined } : entry,
    );
    const target = stub(byDownload({ library: [row(1), row(2)] }), undefined, { queue });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses an apply as a stale plan when the download behind the queue row changes", async () => {
    const queue = queueRows.map((entry) => ({ ...entry }));
    const files = [row(1), row(2)];
    const target = stub(
      byDownload({ "example-download-1": files, "example-download-3": files }),
      undefined,
      { queue },
    );
    const scanned = await inspectDownload(target, 501);
    const planned = await importAll(target, references(scanned), "plan");
    const first = queue.find((entry) => entry.id === 501);
    if (first !== undefined) {
      first.downloadId = "example-download-3";
    }

    const applied = await call(execute, target.context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(["stale_plan", "stale_reference"]).toContain(onlyOutcome(applied).error?.code);
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending nothing, a file the library has since come to hold", async () => {
    const files = [row(1), row(2)];
    const target = stub(byDownload({ "example-download-1": files }));
    const scanned = await inspectDownload(target, 501);
    files[0] = { ...row(1), trackFileId: 9_001 };
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(outcome.error?.message).toContain("library-file workflow");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending no command, when whether a track holds a file is unknown", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      hasFile: (track) => (track === 1072 ? null : false),
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    // Release 105 lists the track that does not say.
    expect(lastSince(target, before)).toBe("GET track?albumReleaseId=105");
    expect(outcome.error).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation: "The application's operator has to check that album in the application.",
    });
    expect(outcome.error?.message).toContain("do not establish");
    expect(target.commands).toEqual([]);
  });

  it("sends an album mapped to another artist's back to its mapping", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }));
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const wrong = await libraryReference(target.context, { view: "artists" }, 18);
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const album = await libraryReference(target.context, { view: "albums", artist }, albumId);
    const correct = async (from: string | undefined, mapping: Record<string, unknown>) =>
      references(
        inspection(
          await call(inspect, target.context, {
            source: "candidate_reprocess",
            candidate: from,
            mapping,
          }),
        ),
      );
    const mapped = await correct(candidate?.reference, { media: wrong });

    const before = target.requests.length;
    const { error } = onlyOutcome(await importAll(target, mapped));
    expect(lastSince(target, before)).toBe(`GET album/${String(albumId)}`);
    expect(error).toMatchObject({
      code: "conflict",
      recoverable: true,
      remediation:
        "Reprocess a candidate with arr_import_inspect, naming an artist and an album of that artist in mapping.media and mapping.album. Then import the candidates that returns.",
    });
    expect(error?.message).toContain("under another artist");
    expect(target.commands).toEqual([]);

    const corrected = await correct(mapped[0], { media: artist, album });
    expect(onlyOutcome(await importAll(target, corrected)).status).toBe("ok");
    expect(target.commands).toHaveLength(1);
  });

  it("discloses every track a replaced file backs, and a plan goes stale when that changes", async () => {
    const trackFiles: Record<number, number> = { 1071: 6_000, 1075: 6_000 };
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      held: [1071, 1075],
      trackFiles,
    });
    const scanned = await inspectDownload(target, 501);

    const planned = await importAll(target, references(scanned), "plan");
    const summaries = (planned.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
    // Track 5 is not imported, but its file is the one track 1's import replaces.
    expect(summaries.join("\n")).toContain("track(s) 1071, 1075");

    trackFiles[1075] = 6_001;
    const applied = await call(execute, target.context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(target.commands).toEqual([]);
  });

  it("rechecks the replaced file after the final reprocess and releases its reservation on drift", async () => {
    const trackFiles = { 1071: 6000 };
    const target = stub(byDownload({ "example-download-1": [row(1)] }), undefined, {
      held: [1071],
      trackFiles,
      answer: () => {
        if (target.reprocessed.length === 2) trackFiles[1071] = 6001;
        return undefined;
      },
    });
    const tokens = references(await inspectDownload(target, 501));
    expect(onlyOutcome(await importAll(target, tokens)).error?.code).toBe("stale_reference");
    expect(target.commands).toHaveLength(0);
    expect(target.context.state.downloadClaims.size).toBe(0);
  });

  it("refuses, sending nothing, an album one of whose files the scan names without a path", async () => {
    const pathless = { ...row(3), path: null, relativePath: null };
    // A name relative to the folder stands in for no path.
    const relative = { ...row(4), path: null, relativePath: "example-4.flac" };
    // Named so at inspection, the album's group is unknown; named so only
    // afterwards, the fresh scan cannot show the album whole.
    for (const missing of [pathless, relative]) {
      for (const late of [false, true]) {
        const files = late ? [row(1), row(2)] : [row(1), row(2), missing];
        const target = stub(byDownload({ "example-download-1": files }));
        const scanned = await inspectDownload(target, 501);
        if (late) {
          files.push(missing);
        }
        const before = target.requests.length;
        const scans = target.scans.length;

        const outcome = onlyOutcome(await importAll(target, references(scanned)));
        const label = `${String(missing.relativePath)} ${String(late)}`;
        expect(outcome.error?.code, label).toBe(late ? "conflict" : "invalid_input");
        if (late) {
          expect(target.scans, label).toHaveLength(scans + 1);
          expect(outcome.error?.message, label).toContain("without a path");
          expect(outcome.error?.remediation, label).toBe(importByHand);
          expect(outcome.error?.recoverable, label).toBe(false);
        }
        expect(writesSince(target, before)).toEqual([]);
      }
    }
  });

  it("refuses a candidate inspected as not importable, even once a reprocess would clear it", async () => {
    const target = stub(
      byDownload({
        "example-download-1": [
          { ...row(1), rejections: [{ reason: "Example rejection", type: "permanent" }] },
          row(2),
        ],
      }),
    );
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, when a file's scanned quality or release group has drifted", async () => {
    for (const drift of [
      { quality: { quality: { id: 4, name: "MP3-320" }, revision: { version: 1, real: 0 } } },
      { releaseGroup: "EXAMPLEGRP2" },
    ]) {
      const files = [row(1), row(2)];
      const target = stub(byDownload({ "example-download-1": files }));
      const scanned = await inspectDownload(target, 501);
      files[0] = { ...row(1), ...drift };
      const before = target.requests.length;

      const outcome = onlyOutcome(await importAll(target, references(scanned)));
      expect(outcome.error?.code, JSON.stringify(drift)).toBe("stale_reference");
      expect(writesSince(target, before)).toEqual([]);
    }
  });

  it("tells a file's withheld quality and release group apart from another's, and from no change", async () => {
    const key = lidarrEnvironment.LIDARR_API_KEY ?? "";
    const named = (name: string) => ({
      quality: { quality: { id: 6, name }, revision: { version: 1, real: 0, isRepack: false } },
    });
    for (const [before, after] of [
      [named(`One ${key}`), named(`Two ${key}`)],
      [{ releaseGroup: `One ${key}` }, { releaseGroup: `Two ${key}` }],
    ]) {
      const files = [{ ...row(1), ...before }, row(2)];
      const target = stub(byDownload({ "example-download-1": files }));
      const scanned = await inspectDownload(target, 501);
      expect(JSON.stringify(scanned)).not.toContain(key);
      expect(JSON.stringify(scanned.candidates[0])).toContain(withheldTextMarker);

      files[0] = { ...row(1), ...after };
      const sent = target.requests.length;
      const drifted = onlyOutcome(await importAll(target, references(scanned)));
      expect(drifted.error?.code, JSON.stringify(after)).toBe("stale_reference");
      expect(writesSince(target, sent)).toEqual([]);

      files[0] = { ...row(1), ...before };
      const unchanged = await importAll(target, references(scanned));
      expect(onlyOutcome(unchanged).status, JSON.stringify(before)).toBe("ok");
      expect(target.commands).toHaveLength(1);
      expect(JSON.stringify(target.commands)).toContain(`One ${key}`);
      expect(JSON.stringify([drifted, unchanged])).not.toContain(key);
    }
  });

  it("tells a file's quality and release group apart from others the sanitizer shows alike", async () => {
    const named = (name: string) => ({
      quality: { quality: { id: 6, name }, revision: { version: 1, real: 0, isRepack: false } },
    });
    for (const [before, after] of [
      [named("Example/One"), named("Example/Two")],
      [{ releaseGroup: "Example/One" }, { releaseGroup: "Example/Two" }],
    ]) {
      const files = [{ ...row(1), ...before }, row(2)];
      const target = stub(byDownload({ "example-download-1": files }));
      const scanned = await inspectDownload(target, 501);

      files[0] = { ...row(1), ...after };
      const sent = target.requests.length;
      const drifted = onlyOutcome(await importAll(target, references(scanned)));
      expect(drifted.error?.code, JSON.stringify(after)).toBe("stale_reference");
      expect(writesSince(target, sent)).toEqual([]);

      files[0] = { ...row(1), ...before };
      const unchanged = await importAll(target, references(scanned));
      expect(onlyOutcome(unchanged).status, JSON.stringify(before)).toBe("ok");
      expect(target.commands).toHaveLength(1);
      expect(JSON.stringify(target.commands)).toContain("Example/One");
      expect(JSON.stringify([scanned, drifted, unchanged])).not.toMatch(/Example\/(?:One|Two)/u);
    }
  });

  it("refuses, sending nothing, when a file's quality revision has drifted, corrected or not", async () => {
    for (const revision of [
      { version: 2, real: 0, isRepack: false },
      { version: 1, real: 0, isRepack: true },
    ]) {
      for (const corrected of [false, true]) {
        const files = [row(1), row(2)];
        const target = stub(byDownload({ "example-download-1": files }));
        const scanned = await inspectDownload(target, 501);
        const selection = corrected
          ? inspection(
              await call(inspect, target.context, {
                source: "candidate_reprocess",
                candidate: scanned.candidates[0]?.reference,
                mapping: { quality: "MP3-320" },
              }),
            )
          : scanned;
        files[0] = { ...row(1), quality: { quality: { id: 6, name: "FLAC" }, revision } };
        const before = target.requests.length;

        const outcome = onlyOutcome(await importAll(target, references(selection)));
        expect(outcome.error?.code, `${JSON.stringify(revision)} ${String(corrected)}`).toBe(
          "stale_reference",
        );
        expect(writesSince(target, before)).toEqual([]);
      }
    }
  });

  it("refuses, sending nothing, when the fresh reprocess rejects a file", async () => {
    const files = [row(1), row(2)];
    let rejecting = false;
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      answer: (sent) =>
        rejecting
          ? redecide(files, sent).map((answer) => ({
              ...answer,
              rejections: [{ reason: "Example rejection", type: "permanent" }],
            }))
          : undefined,
    });
    const scanned = await inspectDownload(target, 501);
    rejecting = true;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("upstream_rejection");
    expect(target.commands).toEqual([]);
  });

  it.each([
    ["missing", undefined, "upstream_rejection"],
    ["null", null, "upstream_rejection"],
    ["not a list", "none", "unexpected_response"],
  ] as const)(
    "refuses, sending no command, when the fresh reprocess's rejections are %s",
    async (_case, rejections, code) => {
      const files = [row(1), row(2)];
      let stated = true;
      const target = stub(byDownload({ "example-download-1": files }), undefined, {
        answer: (sent) =>
          stated
            ? undefined
            : redecide(files, sent).map((answer, index) =>
                index === 1 ? { ...answer, rejections } : answer,
              ),
      });
      const scanned = await inspectDownload(target, 501);
      stated = false;

      const outcome = onlyOutcome(await importAll(target, references(scanned)));
      expect(outcome.error?.code).toBe(code);
      expect(target.reprocessed).toHaveLength(1);
      expect(target.commands).toEqual([]);
    },
  );

  it.each([
    ["missing", undefined],
    ["null", null],
  ] as const)(
    "imports no album whose rejections are %s in the scan or in a correction's answer",
    async (_case, rejections) => {
      const unstated = [row(1), { ...row(2), rejections }];
      const target = stub(byDownload({ "example-download-1": unstated }));
      const scanned = await inspectDownload(target, 501);
      expect(scanned.candidates.map(({ decision }) => decision.importable)).toEqual([true, false]);
      expect(onlyOutcome(await importAll(target, references(scanned))).error?.code).toBeDefined();

      const files = [row(1), row(2)];
      const corrected = stub(byDownload({ "example-download-1": files }), undefined, {
        answer: (sent) => redecide(files, sent).map((answer) => ({ ...answer, rejections })),
      });
      const [first] = (await inspectDownload(corrected, 501)).candidates;
      const decided = inspection(
        await call(inspect, corrected.context, {
          source: "candidate_reprocess",
          candidate: first?.reference,
          mapping: { releaseGroup: "OtherGroup" },
        }),
      );
      expect(decided.candidates.map(({ decision }) => decision.importable)).toEqual([false, false]);
      expect(
        onlyOutcome(await importAll(corrected, references(decided))).error?.code,
      ).toBeDefined();
      expect([...target.commands, ...corrected.commands]).toEqual([]);
    },
  );

  it.each([
    ["missing", undefined],
    ["null", null],
    ["one rejection", [{ reason: "Example rejection", type: "permanent" }]],
  ])(
    "imports a selected album on the reprocess's empty lists when only a later scan's are %s",
    async (_case, rejections) => {
      const files = [row(1), row(2)];
      const target = stub(byDownload({ "example-download-1": files }));
      const scanned = await inspectDownload(target, 501);
      files[1] = { ...row(2), rejections };

      expect(onlyOutcome(await importAll(target, references(scanned))).status).toBe("ok");
      expect(target.commands).toHaveLength(1);
    },
  );

  it("refuses the same file named through two inspections", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1)] }));
    const [first] = (await inspectDownload(target, 501)).candidates;
    const [again] = (await inspectDownload(target, 501)).candidates;

    const outcome = onlyOutcome(await importAll(target, [first?.reference, again?.reference]));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(target.commands).toEqual([]);
  });

  it("settles as not attempted when the last reprocess fails, so a retry runs", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      // The precondition's reprocess is the first, the sender's the second.
      failReprocess: 2,
    });
    const scanned = await inspectDownload(target, 501);
    const [repeated] = references(scanned);

    const failed = await importAll(target, [...references(scanned), repeated]);
    expect(target.reprocessed).toHaveLength(2);
    expect(target.requests.at(-1)).toBe("POST manualimport");
    expect(onlyOutcome(failed).error?.code).toBe("unexpected_response");
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(failed.mutation?.requestedEffects).toEqual([]);
    // It does not say that anything was imported.
    expect(onlyOutcome(failed).warnings).toEqual([
      "a candidate was named more than once and counts once",
    ]);
    expect(target.context.state.downloadClaims.size).toBe(0);
    expect(target.commands).toEqual([]);

    const retried = await importAll(target, references(scanned));
    expect(onlyOutcome(retried).status).toBe("ok");
    expect(target.commands).toHaveLength(1);
  });

  it("keeps an explicit import and its receipt after a command POST returns 404", async () => {
    const target = stub(byDownload({ "example-download-1": [row(3)] }), undefined, {
      command: "routeMissing",
      queue: [failedDownload()],
    });
    const tokens = references(await inspectDownload(target, 501));
    const planned = await importAll(target, tokens, "plan");
    const first = await importAll(target, tokens);
    expect(target.commands).toHaveLength(1);
    expect(onlyOutcome(first).error).toMatchObject({
      code: "unexpected_response",
      recoverable: false,
      remediation: expect.stringContaining("restart"),
    });
    expect(first.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(first.mutation?.requestedEffects).not.toEqual([]);
    expect(first.mutation?.requestedEffects).toEqual(planned.mutation?.requestedEffects);
    expect((await importAll(target, tokens)).mutation?.receipt).toEqual(first.mutation?.receipt);
    const fresh = references(await inspectDownload(target, 501));
    expect(onlyOutcome(await importAll(target, fresh)).error?.code).toBe("conflict");
    expect((await fixTitle(mediaContext(target), album)).downloads).toMatchObject([
      { action: "none" },
    ]);
    expect(target.commands).toHaveLength(1);
    expect(target.context.state.downloadClaims.size).toBe(1);
  });

  for (const answer of ["failed", "metadataFailed", "unreadable", "lost"] as const) {
    it(`never resends a command whose answer was ${answer}`, async () => {
      const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
        command: answer,
      });
      const scanned = await inspectDownload(target, 501);
      const planned = await importAll(target, references(scanned), "plan");

      const first = await importAll(target, references(scanned));
      expect(first.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(first.mutation?.requestedEffects).not.toEqual([]);
      expect(first.mutation?.requestedEffects).toEqual(planned.mutation?.requestedEffects);
      // An unreadable answer is still one, so nothing is held until a restart.
      expect(onlyOutcome(first).error).toMatchObject(
        answer === "unreadable"
          ? {
              code: "unexpected_response",
              recoverable: false,
              remediation: `${toolErrorPolicy("unexpected_response").remediation} ${String(
                unknownOutcomeAdvice("arr_import_execute", undefined),
              )}`,
            }
          : answer === "metadataFailed"
            ? {
                code: "metadata_unavailable",
                recoverable: false,
                remediation: `${metadataFailedRemediation} ${unansweredImportAdvice}`,
              }
            : {
                code: answer === "lost" ? "unavailable_application" : "unexpected_response",
                recoverable: false,
                remediation: unansweredImportAdvice,
              },
      );
      expect(target.commands).toHaveLength(1);
      const repeated = await importAll(target, references(scanned));
      expect(repeated.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(repeated.mutation?.requestedEffects).toEqual([]);
      expect(onlyOutcome(repeated).error).toEqual(onlyOutcome(first).error);
      expect(target.commands).toHaveLength(1);
    });
  }

  it("never resends an accepted command, and discloses no path, download, or secret", async () => {
    const files = [
      { ...row(1), name: `example-1.flac ${lidarrEnvironment.LIDARR_API_KEY ?? ""}` },
      row(2),
    ];
    const target = stub(byDownload({ "example-download-1": files }));
    const scanned = await inspectDownload(target, 501);

    const first = await importAll(target, references(scanned));
    const repeated = await importAll(target, references(scanned));
    expect(onlyOutcome(repeated).warnings.join(" ")).toContain("already settled as succeeded");
    expect(target.commands).toHaveLength(1);
    const job = first.mutation?.job;
    const read = await call(findToolDefinition("arr_job_get") as ToolDefinition, target.context, {
      job,
    });
    for (const result of [first, repeated, read]) {
      const text = JSON.stringify(result);
      expect(text).not.toMatch(/\/media\/example|example-download/u);
      expect(text).not.toContain(lidarrEnvironment.LIDARR_API_KEY);
    }
  });

  it("hides every file's folder name and the download id in the answer and in later job reads", async () => {
    const quoting = "Importing Example Folder Extras and Example Folder (example-download-1)";
    const hidden = "Importing [redacted id] and [redacted id] ([redacted id])";
    let ended = false;
    const target = stub(
      byDownload({
        "example-download-1": [
          { ...row(1), folderName: "Example Folder" },
          { ...row(2), folderName: "Example Folder Extras" },
        ],
      }),
      undefined,
      {
        commandMessage: quoting,
        commandList: () => [
          {
            id: 77,
            name: "ManualImport",
            status: ended ? "failed" : "started",
            message: quoting,
          },
        ],
      },
    );
    const applied = await importAll(target, references(await inspectDownload(target, 501)));
    expect(onlyOutcome(applied).warnings).toContain(hidden);

    const job = applied.mutation?.job ?? "";
    const read = () =>
      call(findToolDefinition("arr_job_get") as ToolDefinition, target.context, { job });
    const running = await read();
    const held = target.context.state.jobs.resolve(job);
    ended = true;
    const failed = await read();
    expect(JSON.stringify(failed)).toContain(hidden);
    for (const given of [applied, running, held, failed, await read()]) {
      expect(JSON.stringify(given)).not.toMatch(/Example Folder|example-download/u);
    }
  });

  it("refuses, sending nothing, when the scan now holds a candidate of the album nobody selected", async () => {
    const files = [row(1), row(2)];
    const target = stub(byDownload({ "example-download-1": files }));
    const scanned = await inspectDownload(target, 501);
    files.push(row(3));
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("stale_reference");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, an album whose files name two artists", async () => {
    const target = stub(
      byDownload({ "example-download-1": [row(1), { ...row(2), artist: { id: 30 } }] }),
    );
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, candidates of a scan cut short by the scan limit", async () => {
    // The album's two files, then enough of other albums to pass the limit.
    const files = [
      row(1),
      row(2),
      ...Array.from({ length: defaultScanLimit - 1 }, (_, index) =>
        row(index + 3, { album: 10_000 + index }),
      ),
    ];
    const target = stub(byDownload({ "example-download-1": files }));
    const [candidate] = (await inspectDownload(target, 501, 1)).candidates;
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, [candidate?.reference]));
    expect(outcome.error?.code).toBe("invalid_input");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("leaves an album to a person, sending nothing, when its scan is cut short since", async () => {
    const files = [row(1), row(2)];
    const target = stub(byDownload({ "example-download-1": files }));
    const scanned = await inspectDownload(target, 501);
    files.push(
      ...Array.from({ length: defaultScanLimit - 1 }, (_, index) =>
        row(index + 3, { album: 10_000 + index }),
      ),
    );
    const before = target.requests.length;
    const scans = target.scans.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(target.scans).toHaveLength(scans + 1);
    expect(outcome.error?.code).toBe("conflict");
    expect(outcome.error?.message).toContain("more files than one scan reads");
    expect(outcome.error?.remediation).toBe(importByHand);
    expect(outcome.error?.recoverable).toBe(false);
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending nothing, when the destination has no room for the album", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      free: 2_000,
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation:
        "The application's operator has to make enough room available at the destination.",
    });
    expect(outcome.error?.message).toContain("room");
    expect(lastSince(target, before)).toBe("GET diskspace");
    expect(target.commands).toEqual([]);
    expect(writesSince(target, before)).toEqual(["POST manualimport"]);
  });

  it("sends an album file without a size to the operator", async () => {
    const target = stub(
      byDownload({ "example-download-1": [row(1), { ...row(2), size: undefined }] }),
    );
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;
    const scans = target.scans.length;

    const { error } = onlyOutcome(await importAll(target, references(scanned)));
    expect(error).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation: "The application's operator has to check these files in the application.",
    });
    expect(error?.message).toContain("no size");
    expect(target.scans.length).toBeGreaterThan(scans);
    expect(sentSince(target, before)).not.toContain("GET diskspace");
    expect(target.commands).toEqual([]);
  });

  it("sends an album file whose size is no byte count to the operator, whenever it is read", async () => {
    for (const inspectedSize of [-1, 1_000]) {
      const files = [{ ...row(1), size: inspectedSize }, row(2)];
      const target = stub(byDownload({ "example-download-1": files }));
      const scanned = await inspectDownload(target, 501);
      files[0] = { ...row(1), size: -1 };
      const scans = target.scans.length;

      const { error } = onlyOutcome(await importAll(target, references(scanned)));
      expect(target.scans.length, String(inspectedSize)).toBeGreaterThan(scans);
      expect(error, String(inspectedSize)).toMatchObject({
        code: "conflict",
        recoverable: false,
        remediation: "The application's operator has to check these files in the application.",
      });
      expect(target.commands).toEqual([]);
    }
  });

  it("sends an artist without a folder to the operator", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      artistPath: null,
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const { error } = onlyOutcome(await importAll(target, references(scanned)));
    expect(error).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation:
        "The application's operator has to check the folder of that title in the application.",
    });
    expect(error?.message).toContain("no folder");
    expect(lastSince(target, before)).toBe(`GET artist/${String(artistId)}`);
    expect(target.commands).toEqual([]);
  });

  const unstatedSpace = {
    code: "conflict",
    recoverable: false,
    remediation: "The application's operator has to check the disk space the application reports.",
  };
  it.each([
    ["missing", undefined, unstatedSpace],
    ["null", null, unstatedSpace],
    ["not a number", "plenty", { code: "unexpected_response" }],
  ] as const)(
    "refuses, sending no command, when the free space of the album's own mount is %s",
    async (_case, freeSpace, error) => {
      const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
        mounts: [{ path: "/media/example/example-1", freeSpace, totalSpace: 2e12 }],
      });
      const scanned = await inspectDownload(target, 501);
      const before = target.requests.length;

      const outcome = onlyOutcome(await importAll(target, references(scanned)));
      expect(outcome.error).toMatchObject(error);
      expect(lastSince(target, before)).toBe("GET diskspace");
      expect(target.commands).toEqual([]);
    },
  );

  it("refuses, sending nothing, when a file of the album a corrected group moved to appears", async () => {
    const files = [row(1), row(2)];
    const target = stub(byDownload({ "example-download-1": files }));
    const [candidate] = (await inspectDownload(target, 501)).candidates;
    const artist = await libraryReference(target.context, { view: "artists" }, artistId);
    const other = await libraryReference(target.context, { view: "albums", artist }, 65);
    const moved = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: candidate?.reference,
        mapping: { album: other },
      }),
    );
    // A file the scan maps to the album the group now names, nobody selected.
    files.push(row(3, { album: 65, release: 205 }));
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(moved)));
    expect(outcome.error?.code).toBe("stale_reference");
    expect(writesSince(target, before)).toEqual([]);
  });

  it("refuses, sending no command, a file whose size changes just before the command", async () => {
    const files = [row(1), row(2)];
    let reads = 0;
    const scan = byDownload({ "example-download-1": files });
    const target = stub((query) => {
      if (query.size > 0) {
        reads += 1;
        // The inspection, then the precondition: the third scan is the one
        // the sender reads immediately before its command.
        if (reads === 3) {
          return scan(query).map((entry, index) => (index === 0 ? { ...entry, size: 1 } : entry));
        }
      }
      return scan(query);
    });
    const scanned = await inspectDownload(target, 501);

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("stale_reference");
    expect(target.commands).toEqual([]);
  });

  it("refuses an apply as a stale plan when a field its rows take from the scan has changed", async () => {
    const files = [row(1), row(2)];
    const target = stub(byDownload({ "example-download-1": files }));
    const scanned = await inspectDownload(target, 501);
    const planned = await importAll(target, references(scanned), "plan");
    // The indexer flags a row carries back, which no reference retains.
    files[0] = { ...row(1), indexerFlags: 4 };

    const applied = await call(execute, target.context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(target.commands).toEqual([]);
  });

  it("discloses and rechecks the files of both releases when the import names another one", async () => {
    // The album has selected release 105, whose tracks 1 and 2 hold files; the
    // import names release 106, whose first track holds one too.
    const files = [
      row(1, { release: 106, tracks: [1171] }),
      row(2, { release: 106, tracks: [1172] }),
    ];
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      held: [1071, 1072, 1171],
    });
    const scanned = await inspectDownload(target, 501);

    const planned = await importAll(target, references(scanned), "plan");
    const summaries = (planned.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
    expect(summaries.join("\n")).toContain("track(s) 1171 of album");
    expect(summaries.join("\n")).toContain("from release 105");
    expect(summaries.join("\n")).toContain("track(s) 1071, 1072");
    const reads = (from: number) =>
      target.requests.slice(from).filter((request) => request.startsWith("GET track?"));
    expect(reads(0)).toEqual(
      expect.arrayContaining(["GET track?albumReleaseId=106", "GET track?albumReleaseId=105"]),
    );

    const before = target.requests.length;
    const applied = await call(execute, target.context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error).toBeUndefined();
    expect(target.commands).toHaveLength(1);
    // The precondition and the sender each read both releases again.
    expect(reads(before).filter((request) => request.endsWith("=106"))).toHaveLength(2);
    expect(reads(before).filter((request) => request.endsWith("=105"))).toHaveLength(2);
  });

  it("refuses, sending no command, an album whose releases do not all say whether they are selected", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      monitored: { 105: true, 106: null },
    });
    const scanned = await inspectDownload(target, 501);

    expect(onlyOutcome(await importAll(target, references(scanned))).error?.code).toBe("conflict");
    expect(target.commands).toEqual([]);
  });

  it("discloses a file both releases share, which the import replaces, only as replaced", async () => {
    const files = [
      row(1, { release: 106, tracks: [1171] }),
      row(2, { release: 106, tracks: [1172] }),
    ];
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      held: [1071, 1072, 1171],
      trackFiles: { 1071: 7_000, 1171: 7_000 },
    });
    const scanned = await inspectDownload(target, 501);

    const planned = await importAll(target, references(scanned), "plan");
    const summaries = (planned.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
    const replaced = summaries.find((summary) => summary.startsWith("replaces"));
    const switched = summaries.find((summary) => summary.startsWith("switches"));
    expect(replaced).toContain("track(s) 1071, 1171 of album");
    // Track 1's file is replaced, so it is not also said to stay.
    expect(switched).toContain("back track(s) 1072;");
  });

  it("refuses, sending nothing, an import of a track its release's track read leaves out", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      unlisted: [1072],
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    expect(onlyOutcome(await importAll(target, references(scanned))).error?.code).toBe("conflict");
    expect(writesSince(target, before)).toEqual(["POST manualimport"]);
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending no command, when a mapped track leaves its release's read before the command", async () => {
    const unlisted: number[] = [];
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      unlisted,
      answer: () => {
        if (target.reprocessed.length === 2) {
          unlisted.push(1072);
        }
        return undefined;
      },
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    // The reprocess names the track its release's list leaves out.
    const { error } = onlyOutcome(await importAll(target, references(scanned)));
    expect(target.reprocessed).toHaveLength(2);
    expect(lastSince(target, before)).toBe("GET track?albumReleaseId=105");
    expect(error).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation: "The application's operator has to check that album in the application.",
    });
    expect(target.commands).toEqual([]);
  });

  it.each([
    ["the validation", 1],
    ["the last read before the command", 2],
  ] as const)(
    "asks for another inspection when the album does not list the mapped release at %s",
    async (_case, reprocess) => {
      const options: { -readonly [Key in keyof StubOptions]: StubOptions[Key] } = {
        selectedRelease: 106,
        answer: () => {
          if (target.reprocessed.length === reprocess) {
            options.releases = [106];
          }
          return undefined;
        },
      };
      const target = stub(byDownload({ "example-download-1": [row(1)] }), undefined, options);
      const scanned = await inspectDownload(target, 501);
      const before = target.requests.length;

      const { error } = onlyOutcome(await importAll(target, references(scanned)));
      expect(target.reprocessed).toHaveLength(reprocess);
      expect(lastSince(target, before)).toBe(`GET album/${String(albumId)}`);
      expect(error).toMatchObject({ code: "stale_reference", recoverable: true });
      expect(error?.message).toContain("does not list the release");
      expect(target.commands).toEqual([]);
    },
  );

  it("discloses a track of any release the album lists that a replaced file backs", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      releases: [105, 106, 107],
      held: [1071, 1271],
      trackFiles: { 1071: 8_000, 1271: 8_000 },
    });
    const scanned = await inspectDownload(target, 501);

    const planned = await importAll(target, references(scanned), "plan");
    const summaries = (planned.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
    expect(summaries.join("\n")).toContain("track(s) 1071, 1271 of album");
    expect(target.requests).toContain("GET track?albumReleaseId=107");
  });

  it("refuses, sending nothing, an album of more releases than its shared files can be read for", async () => {
    const releases = Array.from({ length: 26 }, (_, index) => 105 + index);
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      releases,
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    const served = target.requests.slice(before);
    expect(served.filter((request) => request === "GET album/64")).toHaveLength(1);
    expect(outcome.error?.code).toBe("conflict");
    expect(outcome.error?.message).toContain("too many releases");
    expect(outcome.error?.remediation).toBe(importByHand);
    expect(outcome.error?.recoverable).toBe(false);
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending no command, when the named release's tracks change before the command", async () => {
    const held: number[] = [];
    const files = [
      row(1, { release: 106, tracks: [1171] }),
      row(2, { release: 106, tracks: [1172] }),
    ];
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      held,
      answer: () => {
        if (target.reprocessed.length === 2) {
          held.push(1172);
        }
        return undefined;
      },
    });
    const scanned = await inspectDownload(target, 501);

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("stale_reference");
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending no command, when the fresh reprocess answers a track with no id", async () => {
    const files = [row(1), row(2)];
    let changed = false;
    const target = stub(byDownload({ "example-download-1": files }), undefined, {
      answer: (sent) =>
        changed
          ? redecide(files, sent).map((answer, index) =>
              index === 0 ? { ...answer, tracks: [{ id: 1071 }, { id: null }] } : answer,
            )
          : undefined,
    });
    const scanned = await inspectDownload(target, 501);
    changed = true;

    expect(onlyOutcome(await importAll(target, references(scanned))).error?.code).toBe("conflict");
    expect(target.commands).toEqual([]);
  });

  it("refuses, sending no command, when a track gains a file during the last validation", async () => {
    const held: number[] = [];
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }), undefined, {
      held,
      // The sender's own reprocess is the second; the library takes track 1
      // while it runs.
      answer: () => {
        if (target.reprocessed.length === 2) {
          held.push(1071);
        }
        return undefined;
      },
    });
    const scanned = await inspectDownload(target, 501);

    const outcome = onlyOutcome(await importAll(target, references(scanned)));
    expect(outcome.error?.code).toBe("stale_reference");
    expect(target.commands).toEqual([]);
  });

  it("sends an album refiled before the command back to its mapping", async () => {
    let filed = artistId;
    const target = stub(byDownload({ "example-download-1": [row(1)] }), undefined, {
      albumIdentity: () => ({ artistId: filed }),
      answer: () => {
        if (target.reprocessed.length === 2) {
          filed = 18;
        }
        return undefined;
      },
    });
    const scanned = await inspectDownload(target, 501);
    const before = target.requests.length;

    const { error } = onlyOutcome(await importAll(target, references(scanned)));
    expect(target.reprocessed).toHaveLength(2);
    expect(lastSince(target, before)).toBe(`GET album/${String(albumId)}`);
    expect(error).toMatchObject({
      code: "conflict",
      recoverable: true,
      remediation:
        "Reprocess a candidate with arr_import_inspect, naming an artist and an album of that artist in mapping.media and mapping.album. Then import the candidates that returns.",
    });
    expect(error?.message).toContain("under another artist");
    expect(target.commands).toEqual([]);
  });

  it.each([
    [1, { code: "conflict", recoverable: true }, "did not say plainly"],
    [2, { code: "stale_reference", recoverable: true }, "changed since this import was validated"],
  ] as const)(
    "does not call an answer about another album incomplete after reprocess %i",
    async (reprocess, expected, message) => {
      let id = albumId;
      const target = stub(byDownload({ "example-download-1": [row(1)] }), undefined, {
        albumIdentity: () => ({ id }),
        answer: () => {
          if (target.reprocessed.length === reprocess) {
            id = 65;
          }
          return undefined;
        },
      });
      const scanned = await inspectDownload(target, 501);
      const before = target.requests.length;

      const { error } = onlyOutcome(await importAll(target, references(scanned)));
      expect(target.reprocessed).toHaveLength(reprocess);
      expect(lastSince(target, before)).toBe(`GET album/${String(albumId)}`);
      expect(error).toMatchObject(expected);
      expect(error?.message).toContain(message);
      expect(target.commands).toEqual([]);
    },
  );

  it("inspects again when the album selects another release before the command", async () => {
    const monitored: Record<number, unknown> = { 105: true, 106: false };
    const target = stub(byDownload({ "example-download-1": [row(1)] }), undefined, {
      monitored,
      answer: () => {
        if (target.reprocessed.length === 2) {
          Object.assign(monitored, { 105: false, 106: true });
        }
        return undefined;
      },
    });
    const scanned = await inspectDownload(target, 501);

    const { error } = onlyOutcome(await importAll(target, references(scanned)));
    expect(target.reprocessed).toHaveLength(2);
    expect(error).toMatchObject({ code: "stale_reference", recoverable: true });
    expect(target.commands).toEqual([]);
  });

  it.each(["track", "file", "selection", "one selection", "releases"] as const)(
    "sends an album to the operator when the last read before the command leaves out its %s",
    async (omitted) => {
      const trackFiles: Record<number, number> = { 1071: 6_000 };
      const monitored: Record<number, unknown> = { 105: true, 106: false };
      let holds: true | undefined = true;
      const options: { -readonly [Key in keyof StubOptions]: StubOptions[Key] } = {
        held: [1071],
        trackFiles,
        monitored,
        hasFile: (track) => (track === 1071 ? holds : false),
        answer: () => {
          // The sender's own reprocess is the second; only the last check follows it.
          if (target.reprocessed.length === 2) {
            if (omitted === "track") {
              holds = undefined;
            } else if (omitted === "file") {
              trackFiles[1071] = 0;
            } else if (omitted === "selection") {
              monitored[106] = undefined;
            } else if (omitted === "one selection") {
              monitored[106] = true;
            } else {
              options.releases = null;
            }
          }
          return undefined;
        },
      };
      const target = stub(byDownload({ "example-download-1": [row(1)] }), undefined, options);
      const scanned = await inspectDownload(target, 501);
      const before = target.requests.length;

      const result = await importAll(target, references(scanned));
      expect(target.reprocessed).toHaveLength(2);
      expect(lastSince(target, before)).toBe(
        omitted === "track" || omitted === "file"
          ? "GET track?albumReleaseId=105"
          : `GET album/${String(albumId)}`,
      );
      expect(onlyOutcome(result).error).toMatchObject({
        code: "conflict",
        recoverable: false,
        remediation: "The application's operator has to check that album in the application.",
      });
      expect(result.mutation?.receipt?.state).toBe("failed");
      expect(target.commands).toEqual([]);
      expect(target.context.state.downloadClaims.size).toBe(0);
    },
  );

  it.each([
    ["the validation", 2, undefined],
    ["the last scan before the command", 3, "failed"],
  ] as const)(
    "sends an album to the operator when %s leaves out a size the inspection had",
    async (_case, omitting, receipt) => {
      const scan = byDownload({ "example-download-1": [row(1), row(2)] });
      let reads = 0;
      const target = stub((query) => {
        reads += query.size > 0 ? 1 : 0;
        return scan(query).map((entry, index) =>
          query.size > 0 && reads === omitting && index === 0 ? { ...entry, size: null } : entry,
        );
      });
      const scanned = await inspectDownload(target, 501);
      const before = target.requests.length;

      const result = await importAll(target, references(scanned));
      expect(reads).toBe(omitting);
      expect(lastSince(target, before)).toMatch(/^GET manualimport/u);
      expect(onlyOutcome(result).error).toMatchObject({
        code: "conflict",
        recoverable: false,
        remediation: "The application's operator has to check these files in the application.",
      });
      expect(result.mutation?.receipt?.state).toBe(receipt);
      expect(target.commands).toEqual([]);
      expect(target.context.state.downloadClaims.size).toBe(0);
    },
  );

  it("refuses, sending nothing, a selection whose candidates carry different group corrections", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2)] }));
    const scanned = await inspectDownload(target, 501);
    const requalify = async (quality: string) =>
      inspection(
        await call(inspect, target.context, {
          source: "candidate_reprocess",
          candidate: scanned.candidates[0]?.reference,
          mapping: { quality },
        }),
      );
    const lossy = await requalify("MP3-320");
    const lossless = await requalify("FLAC");
    const before = target.requests.length;

    // An uncorrected candidate beside a corrected one, and two corrections.
    for (const selection of [
      [lossy.candidates[0]?.reference, scanned.candidates[1]?.reference],
      [lossy.candidates[0]?.reference, lossless.candidates[1]?.reference],
    ]) {
      const outcome = onlyOutcome(await importAll(target, selection));
      expect(outcome.error?.code).toBe("invalid_input");
      expect(outcome.error?.message).toContain("reprocess");
    }
    expect(sentSince(target, before)).toEqual([]);
    expect(target.commands).toEqual([]);
  });

  it("imports a corrected group under the corrections it was reprocessed with", async () => {
    const target = stub(byDownload({ "example-download-1": [row(1), row(2, { release: 106 })] }));
    const [first, second] = (await inspectDownload(target, 501)).candidates;
    const corrected = inspection(
      await call(inspect, target.context, {
        source: "candidate_reprocess",
        candidate: second?.reference,
        mapping: { releaseOf: first?.reference, quality: "MP3-320" },
      }),
    );

    expect(onlyOutcome(await importAll(target, references(corrected))).status).toBe("ok");
    for (const file of (target.commands[0]?.files ?? []) as Row[]) {
      expect(file).toMatchObject({
        albumReleaseId: 105,
        quality: { quality: { id: 4, name: "MP3-320" } },
      });
    }
  });
});
