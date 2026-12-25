import { beforeEach, describe, expect, it } from "vitest";
import { defaultScanLimit } from "../src/adapters/library/paging.js";
import { createManualClock, type ManualClock } from "../src/state/clock.js";
import { createDownloadClaims, type DownloadClaims } from "../src/state/download-claims.js";
import {
  downloadReasons,
  uncertainCommandWindowMs,
  uncertainHoldMs,
} from "../src/tools/media/downloads.js";
import { fixReasons } from "../src/tools/media/fix.js";
import type { FixResult, StatusResult } from "../src/tools/media/schemas.js";
import { callMediaTool, createMediaContext, noMediaDefaults } from "./support/media.js";
import {
  type ActivityApplication,
  type ActivityInstances,
  createActivityInstances,
} from "./support/media-activity.js";
import { allApplicationsEnvironment } from "./support/tool-context.js";

/**
 * `media_fix` where the queue or the command list leaves out, or garbles, the
 * very thing that decides whether a write is sent.
 *
 * Every altered value is set here, on a copy of a recorded row: no recorded
 * answer carries one. What an application genuinely leaves out — the episode of
 * a download it matched to none, the tracked state of a release it only holds —
 * is told apart from what it always writes.
 */

type Row = Record<string, unknown>;

const setups = {
  sonarr: { title: { kind: "series", id: 100_001 }, row: 502 },
  radarr: { title: { kind: "movie", id: 200_002 }, row: 602 },
} as const;
const applications = ["sonarr", "radarr"] as const;

let instances: ActivityInstances;
let claims: DownloadClaims;
let clock: ManualClock;
/** The recorded row of a download whose import is blocked, by application. */
let blocked: Record<ActivityApplication, Row>;

beforeEach(async () => {
  instances = await createActivityInstances();
  claims = createDownloadClaims();
  clock = createManualClock(Date.parse("2026-11-07T00:00:00Z"));
  const recorded = (application: ActivityApplication): Row => {
    const row = instances
      .state(application)
      .queue.find((candidate) => candidate.id === setups[application].row);
    if (row === undefined) throw new Error("No recorded row");
    return structuredClone(row);
  };
  blocked = { sonarr: recorded("sonarr"), radarr: recorded("radarr") };
  // One importable file for each application's blocked download.
  const [episode] = instances.state("sonarr").manualimport;
  instances.state("sonarr").manualimport = [
    {
      ...episode,
      path: "/media/example/downloads/complete/example-series/Example Series - S02E01.mkv",
      relativePath: "Example Series - S02E01.mkv",
      seasonNumber: 2,
      episodes: [{ id: 1003, seasonNumber: 2, episodeNumber: 1 }],
      rejections: [],
    },
  ];
  const [movie] = instances.state("radarr").manualimport;
  instances.state("radarr").manualimport = [
    { ...movie, movie: { id: 9, title: "Example Awaited Movie" } },
  ];
});

function context() {
  return createMediaContext(instances, noMediaDefaults, allApplicationsEnvironment, {
    claims,
    clock,
  });
}

async function fix(application: ActivityApplication) {
  return (await callMediaTool<FixResult>("media_fix", context(), setups[application].title))
    .content;
}

async function status(application: ActivityApplication) {
  return (await callMediaTool<StatusResult>("media_status", context(), setups[application].title))
    .content;
}

/** The writes sent, as `METHOD route`. */
function writes(): string[] {
  return instances.mutations().map((request) => `${request.method} ${request.route}`);
}

/** Fields as set; a member set to `undefined` is left out of the answer. */
function row(application: ActivityApplication, fields: Row): Row {
  const changed = { ...blocked[application], ...fields };
  return Object.fromEntries(Object.entries(changed).filter(([, value]) => value !== undefined));
}

const failed = {
  status: "failed",
  trackedDownloadState: "failed",
  trackedDownloadStatus: "error",
};
const stalled = {
  status: "warning",
  trackedDownloadState: "downloading",
  trackedDownloadStatus: "warning",
};

/** What a field can hold instead of an answer that can be read. */
const unread = [
  ["missing", undefined],
  ["null", null],
  ["blank", " "],
  ["a word nobody named", "somethingNew"],
] as const;

describe.each(applications)(
  "media_fix on a warning or failure that does not say what is wrong (%s)",
  (application) => {
    it.each(unread)("replaces nothing while the tracked state is %s", async (_case, value) => {
      for (const status of ["warning", "downloading", "failed", undefined]) {
        instances.state(application).queue = [
          row(application, { ...stalled, status, trackedDownloadState: value }),
        ];
        expect((await fix(application)).downloads).toMatchObject([
          { action: "none", reason: downloadReasons.unrecognized },
        ]);
      }
      expect(writes()).toEqual([]);
      expect(claims.size).toBe(0);
    });

    it.each(unread)("replaces nothing while the status is %s", async (_case, value) => {
      instances.state(application).queue = [row(application, { ...stalled, status: value })];
      expect((await status(application)).downloads).toMatchObject([
        { state: "stuck", remedy: "none", reason: downloadReasons.unrecognized },
      ]);
      expect((await fix(application)).downloads).toMatchObject([
        { action: "none", reason: downloadReasons.unrecognized },
      ]);
      expect(writes()).toEqual([]);
    });

    it.each(["status", "trackedDownloadState", "trackedDownloadStatus"])(
      "replaces nothing when %s is not text",
      async (field) => {
        instances.state(application).queue = [row(application, { ...stalled, [field]: 42 })];
        const result = await fix(application);
        expect(result.errors).toHaveLength(1);
        expect(writes()).toEqual([]);
      },
    );

    it("still replaces a download that is downloading and reported stalled", async () => {
      for (const status of ["warning", "downloading"]) {
        instances.state(application).queue = [row(application, { ...stalled, status })];
        expect((await fix(application)).downloads).toMatchObject([{ action: "replaced" }]);
      }
      expect(writes()).toHaveLength(2);
    });
  },
);

describe.each(applications)(
  "media_fix on a download whose client reports a failure (%s)",
  (application) => {
    it.each(["importPending", "importing", "imported"])(
      "leaves it alone while its tracked state is %s",
      async (trackedDownloadState) => {
        instances.state(application).queue = [
          row(application, { ...failed, trackedDownloadState, trackedDownloadStatus: "ok" }),
        ];
        expect((await status(application)).downloads).toMatchObject([{ state: "importing" }]);
        expect((await fix(application)).downloads).toEqual([]);
        expect(writes()).toEqual([]);
      },
    );

    it.each([null, "somethingNew"])(
      "replaces nothing while its import is pending with tracked status %s",
      async (trackedDownloadStatus) => {
        instances.state(application).queue = [
          row(application, {
            ...failed,
            trackedDownloadState: "importPending",
            trackedDownloadStatus,
          }),
        ];
        expect((await fix(application)).downloads).toMatchObject([
          { action: "none", reason: downloadReasons.unrecognized },
        ]);
        expect(writes()).toEqual([]);
      },
    );

    it.each(["importBlocked", "importPending"])(
      "judges its files when its import is blocked (%s)",
      async (trackedDownloadState) => {
        const files = instances.state(application).manualimport;
        instances.state(application).queue = [
          row(application, { ...failed, trackedDownloadState }),
        ];
        instances.state(application).manualimport = [];
        expect((await fix(application)).downloads).toMatchObject([
          { action: "none", reason: downloadReasons.noFiles },
        ]);
        expect(writes()).toEqual([]);

        instances.state(application).manualimport = files;
        expect((await fix(application)).downloads).toMatchObject([{ action: "import_started" }]);
        expect(writes()).toEqual(["POST command"]);
      },
    );

    it.each(["failed", "failedPending", "downloading"])(
      "still replaces it when its tracked state is %s",
      async (trackedDownloadState) => {
        instances.state(application).queue = [
          row(application, { ...failed, trackedDownloadState }),
        ];
        expect((await fix(application)).downloads).toMatchObject([{ action: "replaced" }]);
        expect(writes()).toEqual([`DELETE queue/${setups[application].row}`]);
      },
    );
  },
);

describe.each(applications)(
  "media_fix beside a download that may be importing (%s)",
  (application) => {
    const other = { id: 950, downloadId: "another-release", trackedDownloadStatus: "ok" };

    async function refuses(fields: Row): Promise<void> {
      instances.state(application).queue = [
        blocked[application],
        row(application, { ...other, ...fields }),
      ];
      expect((await status(application)).downloads?.[0]).toMatchObject({
        remedy: "none",
        reason: downloadReasons.targetImporting,
      });
      expect((await fix(application)).downloads?.[0]).toMatchObject({
        action: "none",
        reason: downloadReasons.targetImporting,
      });
      expect(writes()).toEqual([]);
    }

    it.each(unread)(
      "imports nothing while the other's tracked state is %s",
      async (_case, value) => {
        // The client's status does not say: the application keeps a tracked
        // state while that status goes on changing.
        for (const status of ["completed", "paused", "failed", "somethingNew", undefined]) {
          await refuses({ status, trackedDownloadState: value });
        }
      },
    );

    it("imports nothing while the other is importing, whatever its client says", async () => {
      for (const status of ["completed", "paused", "warning", "failed"]) {
        await refuses({ status, trackedDownloadState: "importing" });
      }
    });

    it.each([
      ["ok", "failed"],
      [null, "failed"],
      ["somethingNew", "failed"],
      ["ok", "downloadClientUnavailable"],
    ])(
      "imports nothing while the other's import is pending with tracked status %s and client status %s",
      async (trackedDownloadStatus, status) => {
        await refuses({ status, trackedDownloadState: "importPending", trackedDownloadStatus });
      },
    );

    it("imports nothing while the other is imported, though its client reports a failure", async () => {
      await refuses({ status: "failed", trackedDownloadState: "imported" });
    });

    it.each([
      ["a download id and a tracked status", { trackedDownloadStatus: "ok" }],
      ["a download id", { trackedDownloadStatus: null }],
      ["a tracked status", { trackedDownloadStatus: "ok", downloadId: null }],
    ])("imports nothing beside an unavailable client's row that has %s", async (_case, fields) => {
      await refuses({
        status: "downloadClientUnavailable",
        trackedDownloadState: null,
        ...fields,
      });
    });

    it("imports nothing when only one of the other's rows is known not to be importing", async () => {
      instances.state(application).queue = [
        blocked[application],
        row(application, { ...other, trackedDownloadState: "ignored" }),
        row(application, { ...other, id: 951, trackedDownloadState: "importing" }),
      ];
      expect((await fix(application)).downloads?.[0]).toMatchObject({
        action: "none",
        reason: downloadReasons.targetImporting,
      });
      expect(writes()).toEqual([]);
    });

    it("imports nothing when the other's state is not text, or the queue cannot be read", async () => {
      instances.state(application).queue = [
        blocked[application],
        row(application, { ...other, trackedDownloadState: 42 }),
      ];
      expect((await fix(application)).errors).toHaveLength(1);
      instances.intercept((request) =>
        request.route === "queue/details" ? new Response("{}", { status: 503 }) : undefined,
      );
      expect((await fix(application)).errors).toHaveLength(1);
      expect(writes()).toEqual([]);
    });

    it.each([
      ["is still downloading", { status: "downloading", trackedDownloadState: "downloading" }],
      [
        "is downloading under a status nobody named",
        { status: "x", trackedDownloadState: "downloading" },
      ],
      [
        "has a pending import that is blocked, though its client is unavailable",
        {
          status: "downloadClientUnavailable",
          trackedDownloadState: "importPending",
          trackedDownloadStatus: "warning",
        },
      ],
      ["is only held as a delayed release", { status: "delay", downloadId: null }],
      [
        "is only held for an unavailable client",
        { status: "downloadClientUnavailable", downloadId: null },
      ],
    ] as const)("still imports beside a download that %s", async (_case, fields) => {
      const pending = "trackedDownloadState" in fields ? {} : { trackedDownloadStatus: null };
      instances.state(application).queue = [
        blocked[application],
        row(application, { ...other, trackedDownloadState: null, ...pending, ...fields }),
      ];
      expect((await fix(application)).downloads?.[0]).toMatchObject({ action: "import_started" });
      expect(writes()).toEqual(["POST command"]);
    });
  },
);

describe("media_fix beside a download matched to no episode", () => {
  const importing = {
    id: 950,
    downloadId: "another-release",
    trackedDownloadState: "importing",
    trackedDownloadStatus: "ok",
  };

  it.each([
    ["missing", undefined],
    ["null", null],
    ["zero", 0],
  ])("imports nothing while it is importing and its episode is %s", async (_case, episodeId) => {
    instances.state("sonarr").queue = [blocked.sonarr, row("sonarr", { ...importing, episodeId })];
    expect((await fix("sonarr")).downloads?.[0]).toMatchObject({
      action: "none",
      reason: downloadReasons.targetImporting,
    });
    expect(writes()).toEqual([]);
  });

  it("imports nothing when its episode is not a number", async () => {
    instances.state("sonarr").queue = [
      blocked.sonarr,
      row("sonarr", { ...importing, episodeId: "1003" }),
    ];
    expect((await fix("sonarr")).errors).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it.each([
    ["it is importing another episode", { episodeId: 1004 }],
    [
      "its own import is blocked",
      {
        episodeId: undefined,
        trackedDownloadState: "importBlocked",
        trackedDownloadStatus: "warning",
      },
    ],
  ])("still imports when %s", async (_case, fields) => {
    instances.state("sonarr").queue = [blocked.sonarr, row("sonarr", { ...importing, ...fields })];
    expect((await fix("sonarr")).downloads?.[0]).toMatchObject({ action: "import_started" });
  });

  it("still imports beside one this process is importing into another episode", async () => {
    // Neither row names an episode. The first import holds the one it is for.
    const scanned = instances.state("sonarr").manualimport[0] ?? {};
    for (const episode of instances.state("sonarr").episodes) {
      if (episode.id === 1004) episode.hasFile = false;
    }
    instances.state("sonarr").queue = [row("sonarr", { episodeId: undefined })];
    expect((await fix("sonarr")).downloads).toMatchObject([{ action: "import_started" }]);

    instances.state("sonarr").manualimport = [
      { ...scanned, episodes: [{ id: 1004, seasonNumber: 2, episodeNumber: 2 }] },
    ];
    const second = row("sonarr", { id: 950, downloadId: "another-release", episodeId: undefined });
    instances.state("sonarr").queue.push(second);
    expect((await fix("sonarr")).downloads).toContainEqual(
      expect.objectContaining({ action: "import_started" }),
    );
    expect(writes()).toEqual(["POST command", "POST command"]);
  });
});

describe.each(applications)("media_fix on a row that names no download (%s)", (application) => {
  const absent = [
    ["missing", undefined],
    ["null", null],
    ["blank", " "],
  ] as const;

  function loseDelete(): void {
    let lost = false;
    instances.intercept((request) => {
      if (request.method !== "DELETE" || lost) return undefined;
      lost = true;
      throw new TypeError("fetch failed");
    });
  }

  it.each(absent)("replaces nothing whose download id is %s", async (_case, downloadId) => {
    for (const fields of [failed, stalled]) {
      instances.state(application).queue = [row(application, { ...fields, downloadId })];
      expect((await status(application)).downloads).toMatchObject([
        { state: "stuck", remedy: "none", reason: downloadReasons.unnamed },
      ]);
      expect((await fix(application)).downloads).toMatchObject([
        { action: "none", reason: downloadReasons.unnamed },
      ]);
    }
    expect(writes()).toEqual([]);
  });

  it.each(absent)(
    "sends no second replacement while the entry is listed and its id is %s, or once it is back",
    async (_case, downloadId) => {
      loseDelete();
      const listed = row(application, failed);
      instances.state(application).queue = [listed];
      expect((await fix(application)).downloads).toMatchObject([
        { action: "none", reason: fixReasons.replaceUncertain },
      ]);

      // Refiled under another entry id too: a row naming no download can be this one.
      for (const id of [listed.id, 950]) {
        instances.state(application).queue = [{ ...listed, id, downloadId }];
        await fix(application);
        expect(claims.size).toBe(1);
      }
      instances.state(application).queue = [listed];
      expect((await fix(application)).downloads).toMatchObject([
        { action: "none", reason: fixReasons.alreadyFixing },
      ]);
      expect(writes()).toEqual([`DELETE queue/${String(listed.id)}`]);

      // The bound still releases it for want of evidence.
      instances.state(application).queue = [{ ...listed, downloadId }];
      clock.advance(uncertainHoldMs);
      await fix(application);
      expect(claims.size).toBe(0);
    },
  );

  it("keeps the claim when the queue cannot be read, or the id is not text", async () => {
    loseDelete();
    const listed = row(application, failed);
    instances.state(application).queue = [listed];
    await fix(application);
    instances.state(application).queue = [{ ...listed, downloadId: 42 }];
    await fix(application);
    expect(claims.size).toBe(1);
    instances.intercept((request) =>
      request.route === "queue/details" ? new Response("{}", { status: 503 }) : undefined,
    );
    await fix(application);
    expect(claims.size).toBe(1);
    expect(writes()).toHaveLength(1);
  });

  it("keeps the claim beside an unavailable client's row that has a tracked status", async () => {
    loseDelete();
    const listed = row(application, failed);
    instances.state(application).queue = [listed];
    await fix(application);
    const unnamed = {
      ...listed,
      id: 950,
      downloadId: null,
      status: "downloadClientUnavailable",
      trackedDownloadState: null,
    };
    for (const trackedDownloadStatus of ["ok", "somethingNew"]) {
      instances.state(application).queue = [{ ...unnamed, trackedDownloadStatus }];
      await fix(application);
      expect(claims.size).toBe(1);
    }
  });

  it("settles beside a release that is only held, which has no download id to name", async () => {
    loseDelete();
    instances.state(application).queue = [row(application, failed)];
    await fix(application);
    const held = { downloadId: null, trackedDownloadState: null, trackedDownloadStatus: null };
    instances.state(application).queue = [
      row(application, { ...held, id: 950, status: "delay" }),
      row(application, { ...held, id: 951, status: "downloadClientUnavailable" }),
    ];
    await fix(application);
    expect(claims.size).toBe(0);
  });
});

describe.each(applications)(
  "media_fix after a lost import, from the command list (%s)",
  (application) => {
    const ended = { id: 1, name: "RssSync", commandName: "Rss Sync", status: "completed" };

    /** Loses the answer to the import, then asks again once a list can settle it. */
    async function retryWith(commands: readonly unknown[] | Response): Promise<number> {
      let lost = false;
      instances.intercept((request) => {
        if (request.route !== "command") return undefined;
        if (request.method === "GET") {
          return commands instanceof Response
            ? commands.clone()
            : new Response(JSON.stringify(commands), { status: 200 });
        }
        if (lost) return undefined;
        lost = true;
        throw new TypeError("fetch failed");
      });
      instances.state(application).queue = [blocked[application]];
      expect((await fix(application)).downloads).toMatchObject([
        { action: "none", reason: fixReasons.importUncertain },
      ]);
      clock.advance(uncertainCommandWindowMs);
      await fix(application);
      return writes().length;
    }

    it.each([
      ["names nothing", { id: 2, status: "started" }],
      ["has only null names", { id: 2, name: null, commandName: null, status: "queued" }],
      ["has blank names", { id: 2, name: " ", commandName: "", status: "queued" }],
      ["has a name that is not text", { id: 2, name: 42, status: "started" }],
      ["is an import with no status", { id: 2, name: "ManualImport" }],
      ["is an import with a null status", { id: 2, name: "ManualImport", status: null }],
      [
        "is an import in a state nobody named",
        { id: 2, name: "ManualImport", status: "somethingNew" },
      ],
      ["is an import whose status is not text", { id: 2, name: "ManualImport", status: 42 }],
      [
        "is an import by its label alone",
        { id: 2, commandName: "Manual Import", status: "queued" },
      ],
      [
        "is an import by its body alone",
        { id: 2, body: { name: "ManualImport" }, status: "queued" },
      ],
      [
        "names two commands",
        { id: 2, name: "RssSync", commandName: "Manual Import", status: "queued" },
      ],
      [
        "is an import by the one name that can be read",
        { id: 2, name: 42, commandName: "Manual Import", status: "started" },
      ],
      ["is not a record", null],
    ])("sends no second import while a command %s", async (_case, command) => {
      expect(await retryWith([ended, command])).toBe(1);
      expect(claims.size).toBe(1);

      clock.advance(uncertainHoldMs - uncertainCommandWindowMs - 1);
      await fix(application);
      expect(writes()).toHaveLength(1);
      clock.advance(1);
      await fix(application);
      expect(writes()).toHaveLength(2);
    });

    it.each([
      ["cannot be read", new Response("{}", { status: 503 })],
      ["is not a list", new Response("{}", { status: 200 })],
      ["is longer than one read covers", Array.from({ length: defaultScanLimit + 1 }, () => ended)],
    ])("sends no second import while the list %s", async (_case, commands) => {
      expect(await retryWith(commands)).toBe(1);
      expect(claims.size).toBe(1);
    });

    it.each([
      ["is empty", []],
      ["holds an import that ended", [{ id: 2, name: "ManualImport", status: "Failed" }]],
      ["holds an ended command with no name", [{ id: 2, status: "completed" }]],
      ["holds another command still running", [{ id: 2, name: "RssSync", status: "started" }]],
      ["holds another command with no status", [{ id: 2, name: "RssSync" }]],
      [
        "holds another command still running, whose body cannot be read",
        [{ id: 2, name: "RssSync", body: 42, status: "started" }],
      ],
      [
        "holds another command still running, whose label is not text",
        [{ id: 2, name: "RssSync", commandName: 42, status: "started" }],
      ],
      ["holds a malformed field nothing depends on", [{ ...ended, started: 42, message: {} }]],
    ])("sends the import again when the list %s", async (_case, commands) => {
      expect(await retryWith(commands)).toBe(2);
    });
  },
);
