import { beforeEach, describe, expect, it } from "vitest";
import { fileIdentity } from "../src/adapters/import/candidates.js";
import { submitManualImport } from "../src/adapters/import/execute.js";
import { createWorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { downloadReasons } from "../src/tools/media/downloads.js";
import type { FixResult } from "../src/tools/media/schemas.js";
import { fixtureBody, jsonResponse, libraryHarness } from "./support/library.js";
import { reprocessAnswer } from "./support/manual-import.js";
import { callMediaTool, createMediaContext, noMediaDefaults } from "./support/media.js";
import {
  type ActivityApplication,
  type ActivityInstances,
  createActivityInstances,
} from "./support/media-activity.js";
import { allApplicationsEnvironment, createTestToolContext } from "./support/tool-context.js";

/**
 * An import whose answers leave out something it rests on.
 *
 * Whether a file is rejected, whether it fits, and which episodes it holds are
 * each read from the application, and each can come back missing. Every case
 * runs through to the command: `arr_import_execute` with a candidate its caller
 * inspected, and `media_fix`, which imports what the application decided by
 * itself. Every altered value is set here; no recorded answer carries one.
 */

type Row = Record<string, unknown>;

const inspectTool = findToolDefinition("arr_import_inspect") as ToolDefinition;
const executeTool = findToolDefinition("arr_import_execute") as ToolDefinition;
const activityTool = findToolDefinition("arr_activity_query") as ToolDefinition;
const libraryTool = findToolDefinition("arr_library_query") as ToolDefinition;

const applications = ["sonarr", "radarr"] as const;
const setups = {
  sonarr: { title: { kind: "series", id: 100_001 }, queueId: 502 },
  radarr: { title: { kind: "movie", id: 200_002 }, queueId: 602 },
} as const;
const file = {
  sonarr: "/media/example/downloads/complete/example-series/Example Series - S02E01.mkv",
  radarr: "/media/example/downloads/complete/example-movie/Example Awaited Movie.mkv",
};
const episode = { id: 1003, seasonNumber: 2, episodeNumber: 1 };

let instances: ActivityInstances;
let context: ToolContext;
/** Changes a scan's row; the scan's ordinal counts from 1. */
let scanned: (row: Row, scan: number) => Row;
/** Changes a reprocess's answered row. */
let answered: (row: Row) => Row;

beforeEach(async () => {
  instances = await createActivityInstances();
  context = createTestToolContext({
    environment: { ...allApplicationsEnvironment },
    fetch: instances.fetch,
    state: createWorkflowState(),
  });
  scanned = (row) => row;
  answered = (row) => row;
  const definitions = new Map<string, unknown>();
  for (const application of applications) {
    const state = instances.state(application);
    state.queue = state.queue.filter((row) => row.id === setups[application].queueId);
    state.diskspace = [{ path: "/media", freeSpace: 1e12, totalSpace: 2e12 }];
    const [row] = state.manualimport;
    state.manualimport = [
      {
        ...row,
        path: file[application],
        relativePath: file[application].split("/").at(-1),
        rejections: [],
        ...(application === "sonarr"
          ? { seasonNumber: 2, episodes: [episode] }
          : { movie: { id: 9, title: "Example Awaited Movie" } }),
      },
    ];
    for (const route of ["qualitydefinition", "language"] as const) {
      definitions.set(`${application} ${route}`, await fixtureBody(application, route));
    }
  }
  let scans = 0;
  instances.intercept(({ application, method, route, body }) => {
    const definition = definitions.get(`${application} ${route}`);
    if (definition !== undefined) {
      return jsonResponse(definition);
    }
    if (route !== "manualimport") {
      return undefined;
    }
    if (method === "POST") {
      return jsonResponse((body as Row[]).map((element) => answered(reprocessAnswer(element))));
    }
    scans += 1;
    const rows = instances.state(application as ActivityApplication).manualimport;
    return jsonResponse(rows.map((row) => scanned(row, scans)));
  });
});

interface Outcome {
  readonly data?: {
    readonly items?: readonly { readonly reference: string; readonly id?: string }[];
    readonly candidates?: readonly {
      readonly reference: string;
      readonly sizeBytes?: number;
      readonly episodes?: unknown;
      readonly decision: {
        readonly importable: boolean;
        readonly rejections: readonly { readonly reason: string; readonly type: string }[];
      };
    }[];
  };
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly recoverable: boolean;
    readonly remediation: string;
  };
}

/** What a refused import says that only the application's operator can put right. */
function operatorRefusal(remediation: string) {
  return { code: "conflict", recoverable: false, remediation };
}

/** The one application's outcome of a call made as a caller makes it. */
async function run(
  application: ActivityApplication,
  definition: ToolDefinition,
  args: Row,
): Promise<Outcome> {
  // An import names no application: its candidates' references do.
  const scoped = definition === executeTool ? args : { ...args, applications: [application] };
  const result = await definition.handle(context, definition.inputSchema.parse(scoped));
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  const [outcome] = (result as unknown as { applications: readonly Outcome[] }).applications;
  if (outcome === undefined) {
    throw new Error("Expected an outcome");
  }
  return outcome;
}

async function referenceOf(
  application: ActivityApplication,
  definition: ToolDefinition,
  args: Row,
  id: number,
): Promise<string> {
  const { data } = await run(application, definition, args);
  const item = data?.items?.find((entry) => entry.id === String(id));
  if (item === undefined) {
    throw new Error(`Expected record ${String(id)}`);
  }
  return item.reference;
}

/** Inspects the application's blocked download, as a caller does. */
async function inspect(application: ActivityApplication) {
  const { queueId } = setups[application];
  const queue = { view: "queue", detail: "summary" };
  return run(application, inspectTool, {
    source: "queue_item",
    queue: await referenceOf(application, activityTool, queue, queueId),
  });
}

/** The candidate that inspecting the blocked download answers with. */
async function inspected(application: ActivityApplication) {
  const { data } = await inspect(application);
  const [candidate] = data?.candidates ?? [];
  if (candidate === undefined) {
    throw new Error("Expected a candidate");
  }
  return candidate;
}

function execute(application: ActivityApplication, ...candidates: readonly string[]) {
  return run(application, executeTool, {
    mode: "apply",
    candidates,
    importMode: "auto",
  });
}

/**
 * An apply with the requests it sent. A refused one stops at the answer that
 * decided it, which is its last request.
 */
async function traced(application: ActivityApplication, ...candidates: readonly string[]) {
  const before = instances.requests.length;
  const { error } = await execute(application, ...candidates);
  const sent = instances.requests.slice(before).map(({ method, route }) => `${method} ${route}`);
  return { error, sent };
}

async function fix(application: ActivityApplication) {
  const media = createMediaContext(instances, noMediaDefaults, allApplicationsEnvironment);
  const { content } = await callMediaTool<FixResult>("media_fix", media, setups[application].title);
  return content.downloads?.map(({ action, reason }) => ({ action, reason }));
}

/** The files of every import command sent. */
function imported(): unknown[] {
  return instances.mutations().map(({ route, body }) => {
    expect(route).toBe("command");
    return (body as { files: unknown }).files;
  });
}

/** How a row can leave its rejections unsaid. */
const unstated = [
  ["missing", undefined],
  ["null", null],
] as const;

describe.each(applications)("a %s import whose answers are complete", (application) => {
  const entry = {
    path: file[application],
    ...(application === "sonarr" ? { seriesId: 12, episodeIds: [1003] } : { movieId: 9 }),
  };

  it("is sent once, whether its caller or media_fix starts it", async () => {
    const candidate = await inspected(application);
    expect(candidate.decision).toEqual({ importable: true, rejections: [] });
    await execute(application, candidate.reference);
    expect(imported()).toEqual([[expect.objectContaining(entry)]]);

    const again = createMediaContext(instances, noMediaDefaults, allApplicationsEnvironment);
    instances.state(application).commands.clear();
    await callMediaTool<FixResult>("media_fix", again, setups[application].title);
    expect(imported()).toEqual([
      [expect.objectContaining(entry)],
      [expect.objectContaining(entry)],
    ]);
  });
});

describe.each(applications)("a %s row that does not state its rejections", (application) => {
  const unknown = {
    importable: false,
    rejections: [
      { reason: "this instance did not say whether it rejects the file", type: "unknown" },
    ],
  };

  it.each(unstated)("is not importable when the scan's are %s", async (_case, rejections) => {
    scanned = (row) => ({ ...row, rejections });
    const candidate = await inspected(application);
    expect(candidate.decision).toEqual(unknown);

    expect((await execute(application, candidate.reference)).error?.code).toBe("stale_reference");
    expect(await fix(application)).toEqual([{ action: "none", reason: downloadReasons.refused }]);
    expect(imported()).toEqual([]);
  });

  it.each(unstated)(
    "is refused when the reprocess's are %s, though the scan stated none",
    async (_case, rejections) => {
      const candidate = await inspected(application);
      expect(candidate.decision.importable).toBe(true);
      answered = (row) => ({ ...row, rejections });

      const decided = await run(application, inspectTool, {
        source: "candidate_reprocess",
        candidate: candidate.reference,
        mapping: { releaseGroup: "OtherGroup" },
      });
      expect(decided.data?.candidates?.[0]?.decision).toEqual(unknown);
      expect((await execute(application, candidate.reference)).error?.code).toBe("stale_reference");
      expect((await fix(application))?.[0]?.action).toBe("none");
      expect(imported()).toEqual([]);
    },
  );

  it.each(["scan", "reprocess"])("fails the read when the %s's are not a list", async (from) => {
    const garbled = (row: Row) => ({ ...row, rejections: "none" });
    let read: Outcome;
    if (from === "scan") {
      scanned = garbled;
      read = await inspect(application);
    } else {
      const { reference } = await inspected(application);
      answered = garbled;
      read = await execute(application, reference);
    }

    expect(read.error?.code).toBe("unexpected_response");
    expect((await fix(application))?.[0]?.action).toBe("none");
    expect(imported()).toEqual([]);
  });
});

describe.each(applications)("a %s import its caller selected", (application) => {
  it.each([
    ...unstated,
    ["one rejection", [{ reason: "Example rejection", type: "permanent" }]],
  ] as const)(
    "rests on the reprocess's empty list when only a later scan's rejections are %s",
    async (_case, rejections) => {
      const candidate = await inspected(application);
      expect(candidate.decision.importable).toBe(true);
      let later = 0;
      scanned = (row) => {
        later += 1;
        return { ...row, rejections };
      };

      expect((await execute(application, candidate.reference)).error).toBeUndefined();
      expect(later).toBeGreaterThan(0);
      expect(imported()).toEqual([[expect.objectContaining({ path: file[application] })]]);

      // Nobody selected the file here, so the scan has to accept it as well.
      expect(await fix(application)).toEqual([{ action: "none", reason: downloadReasons.refused }]);
      expect(imported()).toHaveLength(1);
    },
  );
});

describe.each(applications)("a %s mount that does not state its free space", (application) => {
  const parent = { path: "/media", freeSpace: 1e12, totalSpace: 2e12 };
  const nested = { ...parent, path: "/media/example" };

  async function importsWith(mounts: readonly Row[]) {
    instances.state(application).diskspace = [...mounts];
    const { reference } = await inspected(application);
    const explicit = await traced(application, reference);
    return { explicit, fixed: await fix(application) };
  }

  it.each([
    ["free space is missing", { ...nested, freeSpace: undefined }],
    ["free space is null", { ...nested, freeSpace: null }],
    ["free space is fractional", { ...nested, freeSpace: 1e12 + 0.5 }],
    ["free space is negative", { ...nested, freeSpace: -1 }],
    ["path is missing", { ...nested, path: undefined }],
    ["path is null", { ...nested, path: null }],
    ["path is blank", { ...nested, path: " " }],
    ["path is relative", { path: "media/example" }],
  ])("sends nothing on the mount above it when its %s", async (_case, mount) => {
    const { explicit, fixed } = await importsWith([parent, mount]);
    expect(explicit.sent.at(-1)).toBe("GET diskspace");
    expect(explicit.error?.message).toContain("did not report free space");
    expect(explicit.error).toMatchObject(
      operatorRefusal(
        "The application's operator has to check the disk space the application reports.",
      ),
    );
    expect(fixed).toEqual([{ action: "none", reason: downloadReasons.unverifiedSpace }]);
    expect(imported()).toEqual([]);
  });

  it.each([
    ["free space is not a number", { ...nested, freeSpace: "plenty" }],
    ["path is not text", { ...nested, path: 7 }],
  ])("fails the read when its %s", async (_case, mount) => {
    const { explicit, fixed } = await importsWith([parent, mount]);
    expect(explicit.sent.at(-1)).toBe("GET diskspace");
    expect(explicit.error?.code).toBe("unexpected_response");
    expect(fixed?.[0]?.action).toBe("none");
    expect(imported()).toEqual([]);
  });

  it("reads a free space of zero as a full mount", async () => {
    const { explicit, fixed } = await importsWith([parent, { ...nested, freeSpace: 0 }]);
    expect(explicit.sent.at(-1)).toBe("GET diskspace");
    expect(explicit.error?.message).toContain("does not have room");
    expect(explicit.error).toMatchObject(
      operatorRefusal(
        "The application's operator has to make enough room available at the destination.",
      ),
    );
    expect(fixed).toEqual([{ action: "none", reason: downloadReasons.noSpace }]);
    expect(imported()).toEqual([]);
  });

  it.each([
    ["elsewhere", "/media/other"],
    ["above the one it lands on", "/"],
  ])("changes nothing when it is %s", async (_case, path) => {
    const { explicit, fixed } = await importsWith([nested, { path }]);
    expect(explicit.error).toBeUndefined();
    expect(fixed).toEqual([{ action: "import_started", reason: undefined }]);
    expect(imported()).toHaveLength(2);
  });
});

describe.each(applications)("a %s import with something else left out", (application) => {
  const route = {
    sonarr: "series/12",
    radarr: "movie/9",
  } as const;

  it("is left to the operator where the file's size is not stated", async () => {
    scanned = (row) => ({ ...row, size: undefined });
    const { reference } = await inspected(application);

    const { error, sent } = await traced(application, reference);
    // The scan that leaves the size out, then the reprocess, which states none.
    expect(sent.slice(-2)).toEqual(["GET manualimport", "POST manualimport"]);
    expect(error?.message).toContain("no size");
    expect(error).toMatchObject(
      operatorRefusal("The application's operator has to check these files in the application."),
    );
    expect(imported()).toEqual([]);
  });

  it("is left to the operator where a later scan leaves the size out", async () => {
    const { reference, sizeBytes } = await inspected(application);
    expect(sizeBytes).toBeGreaterThan(0);
    let later = 0;
    scanned = (row) => {
      later += 1;
      return { ...row, size: undefined };
    };

    const { error, sent } = await traced(application, reference);
    expect(later).toBe(1);
    expect(sent.slice(-2)).toEqual(["GET manualimport", "POST manualimport"]);
    expect(error?.message).toContain("no size");
    expect(error).toMatchObject(
      operatorRefusal("The application's operator has to check these files in the application."),
    );
    expect(imported()).toEqual([]);

    scanned = (row) => ({ ...row, size: (sizeBytes ?? 0) + 1 });
    expect((await execute(application, reference)).error).toMatchObject({
      code: "stale_reference",
      recoverable: true,
    });
    expect(imported()).toEqual([]);
  });

  it("is left to the operator where the title has no folder", async () => {
    const { reference } = await inspected(application);
    let served = 0;
    instances.intercept((request) => {
      if (request.application !== application || request.route !== route[application]) {
        return undefined;
      }
      served += 1;
      return jsonResponse({ id: Number(route[application].split("/")[1]), path: null });
    });

    const { error, sent } = await traced(application, reference);
    expect(served).toBe(1);
    expect(sent.at(-1)).toBe(`GET ${route[application]}`);
    expect(error?.message).toContain("no folder");
    expect(error).toMatchObject(
      operatorRefusal(
        "The application's operator has to check the folder of that title in the application.",
      ),
    );
    expect(imported()).toEqual([]);
  });

  it("is left to the operator where the download names no location any more", async () => {
    const { reference } = await inspected(application);
    const state = instances.state(application);
    state.queue = state.queue.map((row) => ({ ...row, outputPath: null, downloadId: null }));

    const { error, sent } = await traced(application, reference);
    expect(sent.at(-1)).toBe("GET queue/details");
    expect(error?.message).toContain("names no location");
    expect(error).toMatchObject(
      operatorRefusal(
        "The application's operator has to check that download or title in the application.",
      ),
    );
    expect(imported()).toEqual([]);
  });

  const together =
    "Import the candidates one at a time; each is then checked on its own. For one that does not fit, the application's operator has to make enough room available at the destination.";

  /** Inspects files of these sizes, and answers each with its reference. */
  async function sized(sizes: readonly number[], change: (index: number) => Row = () => ({})) {
    const state = instances.state(application);
    const [row] = state.manualimport;
    state.manualimport = sizes.map((size, index) => {
      const path = file[application].replace(".mkv", ` - Part ${String(index + 1)}.mkv`);
      return { ...row, size, path, relativePath: path.split("/").at(-1), ...change(index) };
    });
    const { data } = await inspect(application);
    const candidates = data?.candidates ?? [];
    expect(candidates.map(({ sizeBytes }) => sizeBytes)).toEqual(sizes);
    return candidates;
  }

  /** Room for each file on its own, then what the read for all of them states, and any later one. */
  function shrinkAfter(checks: number, freeSpace: number | undefined) {
    const reads = { served: 0 };
    instances.intercept((request) => {
      if (request.application !== application || request.route !== "diskspace") {
        return undefined;
      }
      reads.served += 1;
      return jsonResponse([
        {
          path: "/media",
          freeSpace: reads.served > checks ? freeSpace : 1_500,
          totalSpace: 2e12,
        },
      ]);
    });
    return reads;
  }

  const noRoom = operatorRefusal(
    "The application's operator has to make enough room available at the destination.",
  );

  it("goes ahead one at a time where the files do not fit together", async () => {
    const [small, large] = await sized([1_000, 1_400]);
    // Only the smaller one still fits.
    const reads = shrinkAfter(2, 1_200);

    const { error, sent } = await traced(
      application,
      small?.reference ?? "",
      large?.reference ?? "",
    );
    expect(reads.served).toBe(3);
    expect(sent.at(-1)).toBe("GET diskspace");
    expect(error?.message).toContain("these files together");
    expect(error).toMatchObject({ code: "conflict", recoverable: true, remediation: together });
    expect(imported()).toEqual([]);

    expect((await execute(application, small?.reference ?? "")).error).toBeUndefined();
    expect((await execute(application, large?.reference ?? "")).error).toMatchObject(noRoom);
    expect(imported()).toEqual([
      [expect.objectContaining({ path: file[application].replace(".mkv", " - Part 1.mkv") })],
    ]);
  });

  it.each([
    ["first", [1_400, 1_000]],
    ["last", [1_000, 1_400]],
  ] as const)(
    "goes ahead one at a time where the file named %s does not fit by itself",
    async (_case, sizes) => {
      const candidates = await sized(sizes);
      const reads = shrinkAfter(0, 1_200);
      const large = candidates[sizes.indexOf(1_400)]?.reference ?? "";
      const small = candidates[sizes.indexOf(1_000)]?.reference ?? "";

      const { error, sent } = await traced(application, ...candidates.map((one) => one.reference));
      // The larger file's own check is the last request: nothing is read for the other one after it.
      const checked = sizes.indexOf(1_400) + 1;
      expect(reads.served).toBe(checked);
      expect(sent.filter((request) => request === `GET ${route[application]}`)).toHaveLength(
        checked,
      );
      expect(sent.at(-1)).toBe("GET diskspace");
      expect(error?.message).toContain(large);
      expect(error).toMatchObject({ code: "conflict", recoverable: true, remediation: together });
      expect(imported()).toEqual([]);

      expect((await execute(application, small)).error).toBeUndefined();
      expect((await execute(application, large)).error).toMatchObject(noRoom);
      // One file named twice is no batch.
      expect((await execute(application, large, large)).error).toMatchObject(noRoom);
      expect(imported()).toHaveLength(1);
    },
  );

  it.each([
    [
      "shrank until neither file fits",
      500,
      "these files together",
      "make enough room available at the destination",
    ],
    [
      "is no longer stated",
      undefined,
      "did not report free space",
      "check the disk space the application reports",
    ],
  ])("is left to the operator where the space %s", async (_case, freeSpace, message, help) => {
    const candidates = await sized([1_000, 1_000]);
    const reads = shrinkAfter(2, freeSpace);

    const { error, sent } = await traced(application, ...candidates.map((one) => one.reference));
    expect(reads.served).toBe(3);
    expect(sent.at(-1)).toBe("GET diskspace");
    expect(error?.message).toContain(message);
    expect(error).toMatchObject(operatorRefusal(`The application's operator has to ${help}.`));
    expect(imported()).toEqual([]);
  });

  it("is left to the operator where two titles share a disk with room for neither file", async () => {
    const otherId = application === "sonarr" ? 13 : 8;
    const other =
      application === "sonarr" ? { series: { id: otherId } } : { movie: { id: otherId } };
    const candidates = await sized([1_000, 1_000], (index) => (index === 1 ? other : {}));
    const folders = instances
      .state(application)
      .titles.filter(({ id }) => id === otherId || id === (application === "sonarr" ? 12 : 9))
      .map(({ path }) => String(path));
    expect(new Set(folders).size).toBe(2);
    expect(folders.every((folder) => folder.startsWith("/media/"))).toBe(true);
    const reads = shrinkAfter(2, 900);

    const { error, sent } = await traced(application, ...candidates.map((one) => one.reference));
    expect(reads.served).toBe(3);
    expect(sent.at(-1)).toBe("GET diskspace");
    expect(error?.message).toContain("these files together");
    expect(error).toMatchObject(noRoom);
    expect(imported()).toEqual([]);
  });

  it("goes ahead one at a time where only the file for another disk fits", async () => {
    const state = instances.state(application);
    const otherId = application === "sonarr" ? 13 : 8;
    expect(state.titles.map(({ id }) => id)).toContain(otherId);
    state.titles = state.titles.map((title) =>
      title.id === otherId ? { ...title, path: "/archive/Example" } : title,
    );
    const other =
      application === "sonarr" ? { series: { id: otherId } } : { movie: { id: otherId } };
    const [full, fits] = await sized([1_000, 1_000], (index) => (index === 1 ? other : {}));
    const reads = { served: 0 };
    instances.intercept((request) => {
      if (request.application !== application || request.route !== "diskspace") {
        return undefined;
      }
      reads.served += 1;
      return jsonResponse([
        { path: "/media", freeSpace: reads.served > 2 ? 900 : 1_500, totalSpace: 2e12 },
        { path: "/archive", freeSpace: 1_500, totalSpace: 2e12 },
      ]);
    });

    const { error, sent } = await traced(application, full?.reference ?? "", fits?.reference ?? "");
    expect(reads.served).toBe(3);
    expect(sent.at(-1)).toBe("GET diskspace");
    expect(error?.message).toContain("these files together");
    expect(error).toMatchObject({ code: "conflict", recoverable: true, remediation: together });
    expect(imported()).toEqual([]);

    expect((await execute(application, full?.reference ?? "")).error).toMatchObject(noRoom);
    expect((await execute(application, fits?.reference ?? "")).error).toBeUndefined();
    expect(imported()).toEqual([
      [expect.objectContaining({ path: file[application].replace(".mkv", " - Part 2.mkv") })],
    ]);
  });
});

describe.each(applications)("a %s file mapped to no title", (application) => {
  /** The title as its caller names it, for a series with the episode. */
  async function named(): Promise<Row> {
    if (application === "radarr") {
      return { media: await referenceOf(application, libraryTool, { view: "movies" }, 9) };
    }
    const series = await referenceOf(application, libraryTool, { view: "series" }, 12);
    const view = { view: "episodes", series };
    return {
      media: series,
      episodes: [await referenceOf(application, libraryTool, view, episode.id)],
    };
  }

  it("is imported once its caller names one", async () => {
    scanned = (row) => ({ ...row, movie: null, series: null, episodes: null });
    const { reference } = await inspected(application);
    const { error, sent } = await traced(application, reference);
    // Refused for what its inspection stated, before the file is looked for.
    expect(sent).not.toContain("GET manualimport");
    expect(error).toMatchObject({
      code: "conflict",
      recoverable: true,
      remediation:
        "Reprocess the candidate with arr_import_inspect, naming the movie, or the series and its episodes, in mapping. Then import the candidate that returns.",
    });
    expect(error?.message).toContain("mapped to no title");
    expect(imported()).toEqual([]);

    const { data } = await run(application, inspectTool, {
      source: "candidate_reprocess",
      candidate: reference,
      mapping: await named(),
    });
    const [corrected] = data?.candidates ?? [];
    expect((await execute(application, corrected?.reference ?? "")).error).toBeUndefined();
    expect(imported()).toEqual([
      [
        expect.objectContaining({
          path: file[application],
          ...(application === "sonarr"
            ? { seriesId: 12, episodeIds: [episode.id] }
            : { movieId: 9 }),
        }),
      ],
    ]);
  });
});

describe.each(applications)("a %s file its title's own scan maps to no title", (application) => {
  it("is sent back to its mapping when the application rejects it", async () => {
    const rejections = [{ reason: "Example rejection", type: "permanent" }];
    scanned = (row) => ({ ...row, movie: null, series: null, episodes: null, rejections });
    answered = (row) => ({ ...row, rejections });
    const [view, id] = application === "sonarr" ? ["series", 12] : ["movies", 9];
    const media = await referenceOf(application, libraryTool, { view }, Number(id));
    const { data } = await run(application, inspectTool, { source: "library_context", media });
    const [candidate] = data?.candidates ?? [];

    const { error, sent } = await traced(application, candidate?.reference ?? "");
    expect(sent.at(-1)).toBe("POST manualimport");
    expect(error?.message).toContain("Example rejection");
    expect(error).toMatchObject({
      code: "upstream_rejection",
      recoverable: true,
      remediation:
        "Reprocess the candidate with arr_import_inspect, naming the movie, or the series and its episodes, in mapping. Then import the candidate that returns.",
    });
    expect(imported()).toEqual([]);
  });
});

describe("a correction naming episodes for a movie", () => {
  it("is refused, and goes ahead with what else it corrects", async () => {
    const { reference } = await inspected("radarr");
    const movie = await referenceOf("radarr", libraryTool, { view: "movies" }, 9);
    const sent: Row[] = [];
    answered = (row) => {
      sent.push(row);
      return row;
    };
    const correct = (mapping: Row) =>
      run("radarr", inspectTool, { source: "candidate_reprocess", candidate: reference, mapping });

    expect((await correct({ episodes: [movie] })).error).toMatchObject({
      code: "unsupported_capability",
      recoverable: false,
      remediation: "This application does not take mapping.episodes.",
    });
    const releaseGroup = "OtherGroup";
    expect((await correct({ episodes: [movie], releaseGroup })).error).toMatchObject({
      code: "invalid_input",
      recoverable: true,
      remediation: "Leave out mapping.episodes.",
    });
    expect(sent).toEqual([]);

    expect((await correct({ releaseGroup })).error).toBeUndefined();
    expect(sent.map((row) => row.releaseGroup)).toEqual([releaseGroup]);
  });
});

describe.each(applications)("a %s file mapped to no title and not decided on", (application) => {
  it.each(unstated)(
    "is not said to need a mapping when its rejections are %s",
    async (_case, rejections) => {
      scanned = (row) => ({ ...row, movie: null, series: null, episodes: null, rejections });
      answered = (row) => ({ ...row, rejections });
      const [view, id] = application === "sonarr" ? ["series", 12] : ["movies", 9];
      const media = await referenceOf(application, libraryTool, { view }, Number(id));
      const { data } = await run(application, inspectTool, { source: "library_context", media });

      const { error, sent } = await traced(application, data?.candidates?.[0]?.reference ?? "");
      expect(sent.at(-1)).toBe("POST manualimport");
      expect(error?.message).toContain("did not say whether it rejects");
      expect(error?.code).toBe("upstream_rejection");
      expect(error?.remediation).not.toContain("mapping");
      expect(imported()).toEqual([]);
    },
  );
});

describe("an episode a row names without identifying it", () => {
  const unidentified = [
    ["missing", {}],
    ["null", { id: null }],
    ["zero", { id: 0 }],
    ["negative", { id: -1 }],
  ] as const;
  const beside = (entry: Row) => (row: Row) => ({ ...row, episodes: [episode, entry] });
  const reason = "this instance names an episode for the file without identifying it";

  it.each(unidentified)(
    "is never left out of the mapping when its id is %s in the scan",
    async (_case, entry) => {
      scanned = beside(entry);
      const candidate = await inspected("sonarr");
      expect(candidate).not.toHaveProperty("episodes");
      expect(candidate.decision).toEqual({
        importable: false,
        rejections: [{ reason, type: "unknown" }],
      });

      expect((await execute("sonarr", candidate.reference)).error?.code).toBe("stale_reference");
      expect(await fix("sonarr")).toEqual([{ action: "none", reason: downloadReasons.unmatched }]);
      expect(imported()).toEqual([]);
    },
  );

  it.each(unidentified)(
    "stops the import when its id is %s in the reprocess",
    async (_case, entry) => {
      const { reference } = await inspected("sonarr");
      answered = beside(entry);

      expect((await execute("sonarr", reference)).error?.message).toContain("episodes");
      expect(await fix("sonarr")).toEqual([{ action: "none", reason: downloadReasons.changed }]);
      expect(imported()).toEqual([]);
    },
  );

  it.each(unidentified)(
    "stops the import when its id is %s only in the scan just before the command",
    async (_case, entry) => {
      // Two scans confirm the import, and the third is the one the command is
      // built from. What it does identify is exactly what was approved.
      let last = 0;
      scanned = (row, scan) => {
        last = scan;
        return scan === 3 ? beside(entry)(row) : row;
      };
      expect(await fix("sonarr")).toEqual([{ action: "none", reason: downloadReasons.changed }]);
      expect(last).toBe(3);
      expect(imported()).toEqual([]);
    },
  );

  it("fails the read when its id is not a number", async () => {
    const { reference } = await inspected("sonarr");
    scanned = beside({ id: "1004" });
    expect((await execute("sonarr", reference)).error?.code).toBe("unexpected_response");
    expect((await fix("sonarr"))?.[0]?.action).toBe("none");
    expect(imported()).toEqual([]);
  });

  it.each([
    ["rejects a file with no episode", [{ reason: "Episodes not selected", type: "permanent" }]],
    ["accepts a file with no episode", []],
  ])(
    "is not dropped by a quality correction, where the reprocess %s",
    async (_case, rejections) => {
      scanned = beside({});
      answered = (row) => ((row.episodes as unknown[]).length === 0 ? { ...row, rejections } : row);
      const { reference } = await inspected("sonarr");
      const decided = await run("sonarr", inspectTool, {
        source: "candidate_reprocess",
        candidate: reference,
        mapping: { quality: "WEBDL-720p" },
      });
      const [corrected] = decided.data?.candidates ?? [];
      expect(corrected).toBeDefined();
      expect(corrected).not.toHaveProperty("episodes");

      expect((await execute("sonarr", corrected?.reference ?? "")).error).toBeDefined();
      for (const { method, route, body } of instances.requests) {
        if (method === "POST" && route === "manualimport") {
          expect((body as Row[])[0]).not.toHaveProperty("episodeIds");
        }
      }
      expect(imported()).toEqual([]);
    },
  );

  it("is settled by a caller who names the episodes", async () => {
    scanned = beside({});
    const { reference } = await inspected("sonarr");
    const series = await referenceOf("sonarr", libraryTool, { view: "series" }, 12);
    const named = await referenceOf("sonarr", libraryTool, { view: "episodes", series }, 1003);
    const decided = await run("sonarr", inspectTool, {
      source: "candidate_reprocess",
      candidate: reference,
      mapping: { episodes: [named] },
    });
    const [corrected] = decided.data?.candidates ?? [];
    expect(corrected?.decision).toEqual({ importable: true, rejections: [] });

    expect((await execute("sonarr", corrected?.reference ?? "")).error).toBeUndefined();
    expect(imported()).toEqual([[expect.objectContaining({ episodeIds: [1003] })]]);
  });

  it("leaves the mapping a caller selected as it is when only a later scan names it", async () => {
    const { reference } = await inspected("sonarr");
    let last = 0;
    scanned = (row, scan) => {
      last = scan;
      return beside({})(row);
    };
    const reprocessed: unknown[] = [];
    answered = (row) => {
      reprocessed.push(row.episodes);
      return row;
    };

    expect((await execute("sonarr", reference)).error).toBeUndefined();
    expect(last).toBeGreaterThan(1);
    expect(reprocessed).toEqual([[expect.objectContaining({ id: 1003 })]]);
    expect(imported()).toEqual([[expect.objectContaining({ episodeIds: [1003] })]]);
  });

  it.each([
    ["with no approved mapping", undefined],
    ["approved for the rest", { mediaId: 12, episodeIds: [1003] }],
  ])("is refused by the sender for a file %s", async (_case, approved) => {
    const state = instances.state("sonarr");
    const commands: unknown[] = [];
    const { client } = libraryHarness("sonarr", ({ url, init }) => {
      if (init.method === "POST") {
        commands.push(init.body);
      }
      return jsonResponse(
        url.pathname.endsWith("/manualimport") ? state.manualimport.map(beside({})) : state.queue,
      );
    });
    const submission = await submitManualImport(
      client,
      "sonarr",
      [
        {
          origin: { sourceKind: "tracked_download", queueItemId: 502, mediaId: 12 },
          identity: fileIdentity(file.sonarr),
          patch: {},
          approved,
        },
      ],
      "auto",
    );
    expect(submission).toMatchObject({
      status: "moved",
      identity: fileIdentity(file.sonarr),
      error: { code: "conflict" },
    });
    expect(commands).toEqual([]);
  });
});
