import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import { fixturePathFor, loadFixture } from "./support/fixtures.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createTestToolContext, fixtureRoot } from "./support/tool-context.js";

/**
 * `arr_job_get` and `arr_job_cancel` over a Lidarr job.
 *
 * A rename or a move is the first thing that starts a Lidarr command, and the
 * job it returns is read back from Lidarr's own `command/{id}`. Every reading
 * here is the recorded Lidarr 3.1.6.5079 command record with its state written
 * over it — the states a running instance moves one command through, which no
 * single capture holds.
 */

const changeTool = findToolDefinition("arr_library_change") as ToolDefinition;
const queryTool = findToolDefinition("arr_library_query") as ToolDefinition;
const jobGet = findToolDefinition("arr_job_get") as ToolDefinition;
const jobCancel = findToolDefinition("arr_job_cancel") as ToolDefinition;

let lidarr: LidarrInstance;
let context: ToolContext;
let recordedCommand: Record<string, unknown>;

beforeEach(async () => {
  lidarr = await startLidarrInstance();
  context = createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr) });
  const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "command")))
    .body as Record<string, unknown>[];
  recordedCommand = recorded[0] ?? {};
});

afterEach(async () => {
  await lidarr.close();
});

async function call(
  definition: ToolDefinition,
  args: Record<string, unknown>,
): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

/** Starts a move of the recorded artist and returns its job, and the command it stands for. */
async function startedJob(): Promise<{ job: string; commandId: number }> {
  const artists = await call(queryTool, {
    view: "artists",
    detail: "full",
    applications: ["lidarr"],
  });
  const artist = (
    artists.applications[0]?.data as {
      items: { id: string; reference: string; rootFolder?: { reference: string } }[];
    }
  ).items.find((item) => item.id === "17");
  const held = lidarr.artists().find((record) => record.id === 17);
  if (artist?.rootFolder === undefined || held === undefined) {
    throw new Error("Expected the recorded artist");
  }
  held.path = "/media/example/elsewhere/example-3";
  const moved = await call(changeTool, {
    intent: "move_media",
    mode: "apply",
    media: artist.reference,
    rootFolder: artist.rootFolder.reference,
  });
  const job = moved.mutation?.job;
  if (job === undefined || !lidarr.writes.some((write) => write.route === "command")) {
    throw new Error("Expected a started job");
  }
  // The double numbers the first command it starts 95,001.
  return { job, commandId: 95_001 };
}

/** The command record the instance answers with, in one state. */
function reading(commandId: number, status: string, result = "unknown"): Record<string, unknown> {
  return { ...recordedCommand, id: commandId, name: "MoveArtist", status, result };
}

function projection(result: ToolResult<unknown>): Record<string, unknown> {
  const data = result.applications[0]?.data;
  if (typeof data !== "object" || data === null) {
    throw new Error("Expected a job projection");
  }
  return data as Record<string, unknown>;
}

describe("a Lidarr job", () => {
  it("is projected from the command a move started, queued and uncancellable", async () => {
    const { job } = await startedJob();
    const read = await call(jobGet, { job });

    expect(read.status).toBe("ok");
    expect(projection(read)).toMatchObject({
      job,
      application: "lidarr",
      command: { name: "MoveArtist", upstreamId: "95001" },
      status: "queued",
      cancellable: false,
    });
    expect(lidarr.requests.at(-1)?.route).toBe("command/95001");
  });

  it("follows the command through running to a terminal result", async () => {
    const { job, commandId } = await startedJob();

    lidarr.replaceCommands([reading(commandId, "started")]);
    expect(projection(await call(jobGet, { job })).status).toBe("started");

    lidarr.replaceCommands([reading(commandId, "completed", "successful")]);
    const ended = projection(await call(jobGet, { job }));
    expect(ended.status).toBe("completed");
    expect(ended.terminal).toMatchObject({ status: "completed", result: "succeeded" });

    // Terminal is held: a later reading is not asked for.
    const before = lidarr.requests.length;
    expect(projection(await call(jobGet, { job })).status).toBe("completed");
    expect(lidarr.requests.length).toBe(before);
  });

  it("reports a command that failed as failed", async () => {
    const { job, commandId } = await startedJob();
    lidarr.replaceCommands([reading(commandId, "failed")]);

    const read = projection(await call(jobGet, { job }));
    expect(read.status).toBe("failed");
    expect(read.terminal).toMatchObject({ result: "failed" });
  });

  it("reports a command the instance no longer holds as unknown", async () => {
    const { job } = await startedJob();
    lidarr.replaceCommands([]);

    const read = await call(jobGet, { job });
    expect(read.status).toBe("ok");
    expect(projection(read).status).toBe("unknown");
    expect(read.applications[0]?.warnings).toContain(
      "the application no longer holds this command record",
    );
  });

  it("is reported uncancellable, and cancelling it sends nothing", async () => {
    const { job } = await startedJob();
    const before = lidarr.writes.length;

    const cancelled = await call(jobCancel, { mode: "apply", job });

    expect(projection(cancelled).outcome).toBe("uncancellable");
    expect(lidarr.writes.length).toBe(before);
  });
});
