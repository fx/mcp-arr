import { beforeAll, describe, expect, it } from "vitest";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import { activityFixture } from "./support/activity.js";
import { createTestToolContext, jsonResponse, lidarrEnvironment } from "./support/tool-context.js";

/**
 * `arr_job_get` and `arr_job_cancel` over a Lidarr job.
 *
 * A Lidarr rename or move runs as a command, and the job standing for it is
 * read back from Lidarr's own `command/{id}`. Every reading here is the
 * recorded Lidarr 3.1.6.5079 command record with its identity and state
 * written over it — the states a running instance moves one command through,
 * which no single capture holds.
 */

const jobGet = findToolDefinition("arr_job_get") as ToolDefinition;
const jobCancel = findToolDefinition("arr_job_cancel") as ToolDefinition;

const command = { name: "MoveArtist", upstreamId: "95001" };
const commandRoute = `https://lidarr.example.invalid/lidarr/api/v1/command/${command.upstreamId}`;

let recordedCommand: Record<string, unknown>;
let recordedStatus: unknown;

beforeAll(async () => {
  const recorded = await activityFixture<Record<string, unknown>[]>("lidarr", "command");
  recordedCommand = recorded[0] ?? {};
  recordedStatus = await activityFixture("lidarr", "system/status");
});

interface LidarrJob {
  readonly context: ToolContext;
  readonly state: WorkflowState;
  readonly job: string;
  /** Every URL the instance was asked for, the capability probe included. */
  readonly requested: string[];
  /** Sets the command record the instance answers with; `undefined` answers 404. */
  answer(reading: Record<string, unknown> | undefined): void;
}

/**
 * A Lidarr instance holding one queued `MoveArtist` command, and the job this
 * server minted for it, which permits no cancellation — the way a move or a
 * rename projects its job.
 */
function lidarrJob(): LidarrJob {
  const state = createWorkflowState();
  const requested: string[] = [];
  let current: Record<string, unknown> | undefined = reading("queued");
  const context = createTestToolContext({
    environment: lidarrEnvironment,
    state,
    fetch: async (url) => {
      requested.push(url);
      if (url.endsWith("/system/status")) {
        return jsonResponse(recordedStatus);
      }
      if (url === commandRoute) {
        return current === undefined
          ? jsonResponse({ message: "NotFound" }, 404)
          : jsonResponse(current);
      }
      return jsonResponse({ message: "NotFound" }, 404);
    },
  });
  const record = state.jobs.project({
    application: "lidarr",
    command,
    observation: { state: "queued" },
    cancellation: { supported: false },
  });
  return {
    context,
    state,
    job: record.reference,
    requested,
    answer: (next) => {
      current = next;
    },
  };
}

/** The command record the instance answers with, in one state. */
function reading(status: string, result = "unknown"): Record<string, unknown> {
  return {
    ...recordedCommand,
    id: Number(command.upstreamId),
    name: command.name,
    commandName: "Move Artist",
    status,
    result,
  };
}

async function call(
  context: ToolContext,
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

function projection(result: ToolResult<unknown>): Record<string, unknown> {
  const data = result.applications[0]?.data;
  if (typeof data !== "object" || data === null) {
    throw new Error("Expected a job projection");
  }
  return data as Record<string, unknown>;
}

describe("a Lidarr job", () => {
  it("is read back from Lidarr's own command route, queued and uncancellable", async () => {
    const { context, job, requested } = lidarrJob();

    const read = await call(context, jobGet, { job });

    expect(read.status).toBe("ok");
    expect(projection(read)).toMatchObject({
      job,
      application: "lidarr",
      command: { name: "MoveArtist", upstreamId: "95001" },
      status: "queued",
      cancellable: false,
    });
    expect(requested.at(-1)).toBe(commandRoute);
  });

  it("follows the command through running to a terminal result", async () => {
    const lidarr = lidarrJob();

    lidarr.answer(reading("started"));
    expect(projection(await call(lidarr.context, jobGet, { job: lidarr.job })).status).toBe(
      "started",
    );

    lidarr.answer(reading("completed", "successful"));
    const ended = projection(await call(lidarr.context, jobGet, { job: lidarr.job }));
    expect(ended.status).toBe("completed");
    expect(ended.terminal).toMatchObject({ status: "completed", result: "succeeded" });

    // Terminal is held: a later reading is not asked for.
    const before = lidarr.requested.filter((url) => url === commandRoute).length;
    expect(projection(await call(lidarr.context, jobGet, { job: lidarr.job })).status).toBe(
      "completed",
    );
    expect(lidarr.requested.filter((url) => url === commandRoute).length).toBe(before);
  });

  it("reports a command that failed as failed", async () => {
    const lidarr = lidarrJob();
    lidarr.answer(reading("failed"));

    const read = projection(await call(lidarr.context, jobGet, { job: lidarr.job }));

    expect(read.status).toBe("failed");
    expect(read.terminal).toMatchObject({ result: "failed" });
  });

  it("reports a command the instance no longer holds as unknown", async () => {
    const lidarr = lidarrJob();
    lidarr.answer(undefined);

    const read = await call(lidarr.context, jobGet, { job: lidarr.job });

    expect(read.status).toBe("ok");
    expect(projection(read).status).toBe("unknown");
    expect(read.applications[0]?.warnings).toContain(
      "the application no longer holds this command record",
    );
  });

  it("is reported uncancellable, and cancelling it sends nothing", async () => {
    const lidarr = lidarrJob();

    const cancelled = await call(lidarr.context, jobCancel, { mode: "apply", job: lidarr.job });

    expect(projection(cancelled).outcome).toBe("uncancellable");
    expect(lidarr.requested.filter((url) => url.includes("/command"))).toEqual([]);
  });
});
