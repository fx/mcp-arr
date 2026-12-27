import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { createApplyRecordStore } from "../src/state/apply-records.js";
import { createManualClock, systemClock } from "../src/state/clock.js";
import {
  type CancellationAcknowledgement,
  createJobStore,
  type JobCancellationSupport,
} from "../src/state/jobs.js";
import { createPlanStore } from "../src/state/plans.js";
import { createReferenceStore } from "../src/state/references.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { createToolError } from "../src/tools/errors.js";
import type { ItemOutcome, ToolResult } from "../src/tools/results.js";
import { unknownOutcomeAdvice } from "../src/tools/unknown-outcome.js";
import { recordedPages } from "./support/activity.js";
import { activity, library, series, upstream } from "./support/held-writes.js";
import { fixtureBody } from "./support/library.js";
import {
  allApplicationsEnvironment,
  arrToolset,
  createTestToolContext,
  jsonResponse,
  testApiKeys,
} from "./support/tool-context.js";

const closeables: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closeables.splice(0).map((closeable) => closeable.close()));
});

const command = { name: "MissingEpisodeSearch", upstreamId: "77" };

const items: readonly ItemOutcome[] = [
  { reference: "med_00000001", status: "ok", warnings: [] },
  {
    reference: "med_00000002",
    status: "error",
    warnings: [],
    error: createToolError({
      code: "upstream_rejection",
      message: "sonarr: nothing satisfied the profile",
      application: "sonarr",
    }),
  },
];

function acknowledging(acknowledgement: CancellationAcknowledgement): JobCancellationSupport {
  return { supported: true, request: async () => acknowledgement };
}

interface JobHarness {
  readonly context: ToolContext;
  readonly state: WorkflowState;
  readonly requested: string[];
  readonly clock: ReturnType<typeof createManualClock>;
}

/** One answer the fake instance gives when asked for the command behind a job. */
type CommandAnswer = { readonly record: unknown } | { readonly status: number };

/**
 * A server with one fake instance whose command record a test describes.
 *
 * The answers are consumed in order and the last one repeats, so a test can
 * describe an instance whose reply changes between two polls — which is the
 * whole of the degradation this change exists to survive. A harness given no
 * answer at all serves `404`, the way all three applications answer a command
 * identifier they no longer hold.
 */
function harness(answers: readonly CommandAnswer[] = []): JobHarness {
  const clock = createManualClock(0);
  const state = createWorkflowState({ clock });
  const requested: string[] = [];
  let reads = 0;
  const context = createTestToolContext({
    environment: allApplicationsEnvironment,
    state,
    fetch: async (url) => {
      requested.push(url);
      if (!/\/command\/[^/]+$/u.test(url)) {
        return jsonResponse({ appName: "Sonarr", version: "9.9.9.9" });
      }
      const answer = answers[Math.min(reads, answers.length - 1)];
      reads += 1;
      if (answer === undefined) {
        return jsonResponse({ message: "not found" }, 404);
      }
      return "status" in answer
        ? jsonResponse({ message: "unavailable" }, answer.status)
        : jsonResponse(answer.record);
    },
  });
  return { context, state, requested, clock };
}

/** The command record an instance answers with, in the shape all three send. */
function commandRecord(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: Number(command.upstreamId),
    name: command.name,
    commandName: "Missing Episode Search",
    status: "started",
    trigger: "manual",
    body: { name: command.name, trigger: "manual", updateScheduledTask: true },
    ...overrides,
  };
}

/** The upstream command route the refresh reads, for one application. */
function commandRoute(application: "sonarr" | "radarr"): string {
  const base =
    application === "sonarr"
      ? "https://sonarr.example.invalid/sonarr/api/v3"
      : "https://radarr.example.invalid/api/v3";
  return `${base}/command/${command.upstreamId}`;
}

/**
 * Calls one job tool and holds its envelope to the tool's own published output
 * schema.
 *
 * Asserting the return value alone would pass for an envelope the server then
 * refuses to publish: `runTool` validates every result against this same schema
 * before it leaves the process and replaces a non-conforming one with
 * `unexpected_response`. Checking it here is what makes these tests evidence
 * about what a caller receives rather than about what the handler returned.
 */
async function callTool(
  context: ToolContext,
  name: "arr_job_get" | "arr_job_cancel",
  input: unknown,
): Promise<ToolResult<unknown>> {
  const definition = findToolDefinition(name);
  if (definition === undefined) {
    throw new Error(`${name} must be registered`);
  }
  const parsed = definition.inputSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(`${name} rejected its own sample input`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success, name).toBe(true);
  return result;
}

function projectionOf(result: ToolResult<unknown>): Record<string, unknown> {
  const data = result.applications[0]?.data;
  if (data === undefined || typeof data !== "object") {
    throw new Error("Expected a job projection");
  }
  return data as Record<string, unknown>;
}

describe("arr_job_get", () => {
  it("reports normalized status, progress, command identity, and per-item outcomes", async () => {
    const { context, state, requested } = harness([{ record: commandRecord() }]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started", progress: { completed: 2, total: 5 }, items },
      cancellation: acknowledging({ kind: "accepted" }),
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    // The job has a failed item, and the shared envelope reports that as
    // partial rather than letting an `ok` status bury it.
    expect(result.status).toBe("partial");
    expect(result.errors.map((error) => error.code)).toEqual(["partial_failure"]);
    expect(projectionOf(result)).toMatchObject({
      job: record.reference,
      application: "sonarr",
      command,
      status: "started",
      progress: { completed: 2, total: 5 },
      cancellable: true,
    });
    expect(result.applications[0]?.items).toEqual(items);
    // The projection is process-local, and reading a job that has not ended
    // still asks the instance what its command is doing now.
    expect(requested).toEqual([commandRoute("sonarr")]);
  });

  it("reports the state the command has reached rather than the one it was minted with", async () => {
    // The defect this covers is an unreached code path, not a wrong one: with
    // nothing calling the refresh, the job answers `queued` forever and this
    // assertion is the one that fails.
    const { context, state, requested } = harness([
      { record: commandRecord({ status: "completed", result: "successful" }) },
    ]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "queued" },
      cancellation: acknowledging({ kind: "accepted" }),
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    expect(requested).toEqual([commandRoute("sonarr")]);
    expect(projectionOf(result)).toMatchObject({
      status: "completed",
      terminal: { status: "completed", result: "succeeded" },
      // Nothing that has ended can be cancelled.
      cancellable: false,
    });
  });

  it("keeps the first, more definite reading when a later one has lost the result", async () => {
    // Observed on a live instance: the same command answered `completed /
    // successful` and, minutes later, `completed / unknown`. The instance here
    // is ready to answer all three ways in turn; the caller is entitled to the
    // definite reading, so the third answer is never asked for.
    const { context, state, requested } = harness([
      { record: commandRecord({ status: "started" }) },
      { record: commandRecord({ status: "completed", result: "successful" }) },
      { record: commandRecord({ status: "completed", result: "unknown" }) },
    ]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "queued" },
      cancellation: { supported: false },
    });

    const running = await callTool(context, "arr_job_get", { job: record.reference });
    const ended = await callTool(context, "arr_job_get", { job: record.reference });
    const again = await callTool(context, "arr_job_get", { job: record.reference });

    // Still running, so the read asked and the answer moved.
    expect(projectionOf(running)).toMatchObject({ status: "started" });
    expect(projectionOf(ended)).toMatchObject({
      status: "completed",
      terminal: { status: "completed", result: "succeeded" },
    });
    expect(projectionOf(again)).toEqual(projectionOf(ended));
    // Two reads reached the instance, not three: a terminal snapshot cannot
    // improve, and asking again is exactly what would have degraded it.
    expect(requested).toEqual([commandRoute("sonarr"), commandRoute("sonarr")]);
  });

  it("refuses a weaker reading even when one reaches the store", async () => {
    // The handler does not ask a second time, but two reads that overlap both
    // resolve a running job before either observes one, so the store's own
    // guard is what settles which reading survives.
    const { state } = harness();
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started" },
      cancellation: { supported: false },
    });

    state.jobs.observe(record.reference, { state: "completed", result: "successful" });
    const degraded = state.jobs.observe(record.reference, { state: "failed" });

    expect(degraded).toMatchObject({
      ok: true,
      record: { status: "completed", terminal: { status: "completed", result: "succeeded" } },
    });
  });

  it("reports a result the application declined to state as unknown, not as a success", async () => {
    // The degradation the other direction: the first reading this job ever gets
    // is the indefinite one. There is no earlier definite reading to hold on
    // to, so the guard that protects one does nothing here — and publishing
    // `succeeded` would be worse than degrading, because it would state an
    // outcome the application explicitly would not.
    const { context, state, requested } = harness([
      { record: commandRecord({ status: "completed", result: "unknown" }) },
      { record: commandRecord({ status: "completed", result: "successful" }) },
    ]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "queued" },
      cancellation: { supported: false },
    });

    const indefinite = await callTool(context, "arr_job_get", { job: record.reference });

    expect(indefinite.status).toBe("ok");
    expect(projectionOf(indefinite)).toMatchObject({ status: "unknown" });
    expect(projectionOf(indefinite).terminal).toBeUndefined();

    // Nothing was settled, so the next read still asks — and a definite answer
    // is accepted when one finally arrives.
    const settled = await callTool(context, "arr_job_get", { job: record.reference });

    expect(requested).toEqual([commandRoute("sonarr"), commandRoute("sonarr")]);
    expect(projectionOf(settled)).toMatchObject({
      status: "completed",
      terminal: { status: "completed", result: "succeeded" },
    });
  });

  it("keeps a completed command that reports no result at all a success", async () => {
    // Prowlarr sends no result field on any command it answers. Saying nothing
    // beyond "it finished" is not the same as declining to say how it finished,
    // and this projection must not collapse the two.
    const { context, state } = harness([{ record: commandRecord({ status: "completed" }) }]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "queued" },
      cancellation: { supported: false },
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    expect(projectionOf(result)).toMatchObject({
      status: "completed",
      terminal: { status: "completed", result: "succeeded" },
    });
  });

  it("names a refused API key while still answering from what it holds", async () => {
    // Two things have to be true at once. The read is `local_first`, so an
    // operator who rotated a key must still get the identity, status, and
    // outcomes this server already holds rather than losing them to an error.
    // And the warning must say the key was refused, because a caller told only
    // that its projection is stale would poll a job that can never advance.
    // Only the successful item, so the envelope's status reflects the refused
    // refresh alone rather than a per-item failure the job already carried.
    const held = items.slice(0, 1);
    const { context, state } = harness([{ status: 401 }]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started", items: held },
      cancellation: { supported: false },
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    expect(result.status).toBe("ok");
    expect(projectionOf(result)).toMatchObject({ status: "started", command });
    expect(result.applications[0]?.items).toEqual(held);

    const warning = result.applications[0]?.warnings.join(" ") ?? "";
    expect(warning).toContain("API key");
    expect(warning).toContain("cannot advance until that is resolved");
    // An outage says the projection is what was last observed and stops there;
    // a refusal has to say more than that, or the two read the same.
    expect(warning).not.toContain("could not reach the instance");

    // The failure describes this call, not the job, so it is not folded into
    // the record and does not outlive the rotated key.
    expect(state.jobs.resolve(record.reference)).toMatchObject({
      ok: true,
      record: { status: "started", warnings: [] },
    });
  });

  it("reports a command the application no longer holds as unknown, without failing", async () => {
    const { context, state, requested } = harness();
    const record = state.jobs.project({
      application: "radarr",
      command,
      observation: { state: "queued" },
      cancellation: { supported: false },
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    expect(requested).toEqual([commandRoute("radarr")]);
    expect(result.status).toBe("ok");
    expect(projectionOf(result)).toMatchObject({ job: record.reference, status: "unknown" });
    expect(result.applications[0]?.warnings).toContain(
      "the application no longer holds this command record",
    );
  });

  it("answers from what it holds when the instance cannot be reached", async () => {
    const { context, state } = harness([{ status: 503 }]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started" },
      cancellation: { supported: false },
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    expect(result.status).toBe("ok");
    expect(projectionOf(result)).toMatchObject({ status: "started" });
    const warning = result.applications[0]?.warnings.join(" ") ?? "";
    expect(warning).toContain("this projection is the state this server last observed");
    // An outage is worth polling through, so it does not tell the caller that
    // the job can never advance — which is what separates it from a refusal.
    expect(warning).not.toContain("cannot advance until that is resolved");
    // A failure that learned nothing is not folded into the record, so it does
    // not outlive the outage.
    expect(state.jobs.resolve(record.reference)).toMatchObject({
      ok: true,
      record: { warnings: [] },
    });
  });

  it("publishes nothing the upstream command carried beyond the projection", async () => {
    const { context, state } = harness([
      { record: commandRecord({ status: "started", duration: "00:00:10.32" }) },
    ]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "queued" },
      cancellation: { supported: false },
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    expect(Object.keys(projectionOf(result)).sort()).toEqual([
      "application",
      "cancellable",
      "command",
      "job",
      "status",
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("trigger");
    expect(serialized).not.toContain("updateScheduledTask");
    expect(serialized).not.toContain("00:00:10.32");
    expect(serialized).not.toContain("Missing Episode Search");
  });

  it("neither derives progress from a command's sentence nor keeps the sentence", async () => {
    // Four polls of a command that narrates itself, which is how the one
    // application that sends a message actually behaves.
    const { context, state } = harness([
      { record: commandRecord({ status: "started", message: "Processing file 1 of 4" }) },
      { record: commandRecord({ status: "started", message: "Processing file 2 of 4" }) },
      { record: commandRecord({ status: "started", message: "Processing file 3 of 4" }) },
      { record: commandRecord({ status: "started", message: "Processing file 4 of 4" }) },
    ]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "queued" },
      cancellation: { supported: false },
    });

    let result = await callTool(context, "arr_job_get", { job: record.reference });
    for (let poll = 0; poll < 3; poll += 1) {
      result = await callTool(context, "arr_job_get", { job: record.reference });
    }

    // The counts inside the sentence are prose, not a contract, so nothing
    // parses them into the published pair — and the sentence itself is not
    // filed as a warning either. Warnings mean something needs attention, and a
    // job read on every poll would otherwise accumulate one line of narration
    // per read until the projection's cap evicted the warnings that matter.
    expect(projectionOf(result).progress).toBeUndefined();
    expect(result.applications[0]?.warnings).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("Processing file");
    expect(state.jobs.resolve(record.reference)).toMatchObject({
      ok: true,
      record: { status: "started", warnings: [] },
    });
  });

  it("keeps the reason a command failed, on the one reading that will ever see it", async () => {
    // The reading that ends a job badly is the only one that carries the
    // instance's sentence, and it happens once: the job is terminal afterwards,
    // so no later read asks again. If it were dropped here it would be gone.
    const { context, state, requested } = harness([
      {
        record: commandRecord({
          status: "failed",
          result: "unsuccessful",
          message: "Search failed: no indexer answered",
        }),
      },
    ]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started" },
      cancellation: { supported: false },
    });

    const failed = await callTool(context, "arr_job_get", { job: record.reference });
    const again = await callTool(context, "arr_job_get", { job: record.reference });

    expect(projectionOf(failed)).toMatchObject({
      status: "failed",
      terminal: { status: "failed", result: "failed" },
    });
    expect(failed.applications[0]?.warnings).toContain("Search failed: no indexer answered");
    // Held on the record rather than only on the call, so the read after it
    // still explains the failure without asking the instance a second time.
    expect(again.applications[0]?.warnings).toContain("Search failed: no indexer answered");
    expect(requested).toEqual([commandRoute("sonarr")]);
  });

  it("withholds a configured API key the failed command's sentence quotes", async () => {
    // A key that is not the generic 32-character shape, which only the exact
    // configured value can catch.
    const { context, state } = harness([
      {
        record: commandRecord({
          status: "failed",
          result: "unsuccessful",
          message: `Search failed: indexer refused key ${testApiKeys.sonarr}`,
        }),
      },
    ]);
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started" },
      cancellation: { supported: false },
    });

    const failed = await callTool(context, "arr_job_get", { job: record.reference });
    const again = await callTool(context, "arr_job_get", { job: record.reference });

    expect(projectionOf(failed).status).toBe("failed");
    for (const result of [failed, again]) {
      expect(JSON.stringify(result)).not.toContain(testApiKeys.sonarr);
      expect(result.applications[0]?.warnings.join(" ")).toContain(
        "[withheld: contained a configured credential]",
      );
    }
  });

  it("still answers from the terminal snapshot after the instance goes away", async () => {
    const { context, state, requested, clock } = harness();
    const record = state.jobs.project({
      application: "radarr",
      command,
      observation: { state: "started" },
      cancellation: acknowledging({ kind: "accepted" }),
    });
    clock.advance(1_000);
    state.jobs.observe(record.reference, { state: "completed", result: "unsuccessful", items });
    clock.advance(600_000);
    state.jobs.observe(record.reference, {
      state: undefined,
      warnings: ["the application no longer holds this command record"],
    });

    const result = await callTool(context, "arr_job_get", { job: record.reference });

    expect(result.status).toBe("partial");
    expect(projectionOf(result)).toMatchObject({
      status: "failed",
      terminal: { status: "failed", result: "failed" },
      cancellable: false,
    });
    expect(result.applications[0]?.items).toEqual(items);
    expect(requested).toEqual([]);
  });

  it("tells a caller its reference was never one this server issued", async () => {
    const { context, requested } = harness();

    const result = await callTool(context, "arr_job_get", { job: "job_neverissuedneverissue" });

    expect(result.status).toBe("error");
    expect(result.errors.map((error) => error.code)).toEqual(["stale_reference"]);
    // Not "the server restarted": nothing about this value was ever a job
    // reference, and sending the caller after a restart it never saw is worse
    // than telling it the argument is wrong.
    expect(result.errors[0]?.message).toContain("never issued");
    expect(result.errors[0]?.message).not.toContain("before this server process started");
    expect(requested).toEqual([]);
  });

  it("distinguishes a job reference this server issued before it restarted", async () => {
    const { context, requested } = harness();
    const previous = createWorkflowState({ clock: createManualClock(0) });
    const stranded = previous.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started" },
      cancellation: { supported: false },
    }).reference;

    const result = await callTool(context, "arr_job_get", { job: stranded });

    expect(result.status).toBe("error");
    expect(result.errors.map((error) => error.code)).toEqual(["stale_reference"]);
    expect(result.errors[0]?.message).toContain("before this server process started");
    expect(requested).toEqual([]);
  });
});

describe("arr_job_cancel", () => {
  function running(cancellation: JobCancellationSupport, answers: readonly CommandAnswer[] = []) {
    const context = harness(answers);
    const record = context.state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started" },
      cancellation,
    });
    return { ...context, record };
  }

  async function cancel(context: ToolContext, job: string): Promise<ToolResult<unknown>> {
    return callTool(context, "arr_job_cancel", { mode: "apply", job });
  }

  it("reports each of the five outcomes without pretending", async () => {
    const cases = [
      {
        acknowledgement: { kind: "accepted" } as const,
        outcome: "cancelled",
        status: "ok",
        receipt: "succeeded",
      },
      {
        acknowledgement: { kind: "requested" } as const,
        outcome: "cancellation_requested",
        status: "ok",
        receipt: "succeeded",
      },
      {
        acknowledgement: { kind: "rejected" } as const,
        outcome: "uncancellable",
        status: "ok",
        receipt: "succeeded",
      },
      {
        acknowledgement: { kind: "already_finished", status: "completed" } as const,
        outcome: "completed",
        status: "ok",
        receipt: "succeeded",
      },
      {
        acknowledgement: {
          kind: "unavailable",
          failure: { kind: "timeout", message: "sonarr: the request timed out" },
        } as const,
        outcome: "unknown",
        // An unconfirmed request may well have reached the application, so
        // neither the receipt nor the envelope claims the mutation succeeded —
        // the projection still reports what was observed.
        status: "error",
        receipt: "outcome_unknown",
      },
    ];

    for (const scenario of cases) {
      const job = running(acknowledging(scenario.acknowledgement));
      const result = await cancel(job.context, job.record.reference);

      expect(result.status, scenario.outcome).toBe(scenario.status);
      expect(projectionOf(result).stage, scenario.outcome).toBe("applied");
      expect(projectionOf(result).outcome, scenario.outcome).toBe(scenario.outcome);
      expect(result.mutation?.receipt?.state, scenario.outcome).toBe(scenario.receipt);
    }
  });

  it("leaves an unconfirmed cancellation reconcilable against upstream state", async () => {
    const job = running(
      acknowledging({
        kind: "unavailable",
        failure: { kind: "timeout", message: "sonarr: the request timed out" },
      }),
    );
    const result = await cancel(job.context, job.record.reference);
    const reference = result.mutation?.receipt?.reference ?? "";

    const reconciled = await job.state.applies.reconcile(reference, async () => ({
      status: "succeeded",
    }));

    expect(reconciled.status).toBe("reconciled");
    expect(job.state.applies.resolve(reference)).toMatchObject({
      ok: true,
      record: { state: "succeeded" },
    });
  });

  it("sends an unconfirmed cancellation to the job, whose status answers it", async () => {
    let requests = 0;
    const job = running(
      {
        supported: true,
        request: async () => {
          requests += 1;
          return {
            kind: "unavailable",
            failure: { kind: "timeout", message: "sonarr: the request timed out" },
          };
        },
      },
      [
        { record: commandRecord({ status: "started" }) },
        { record: commandRecord({ status: "cancelled" }) },
      ],
    );

    const lost = await cancel(job.context, job.record.reference);

    expect(requests).toBe(1);
    expect(lost.applications[0]?.error).toMatchObject({
      code: "conflict",
      recoverable: true,
      remediation: unknownOutcomeAdvice("arr_job_cancel", undefined),
    });
    await cancel(job.context, job.record.reference);
    expect(requests).toBe(1);
    const statuses = [];
    for (let read = 0; read < 2; read += 1) {
      const answer = await callTool(job.context, "arr_job_get", { job: job.record.reference });
      statuses.push((projectionOf(answer) as { status: string }).status);
    }
    expect(statuses).toEqual(["started", "cancelled"]);
  });

  it("does not let a later read overwrite the outcome cancellation established", async () => {
    // The instance would happily report this command as a plain success. The
    // job was cancelled, and reading it again must keep saying so.
    const job = running(acknowledging({ kind: "accepted" }), [
      { record: commandRecord({ status: "completed", result: "successful" }) },
    ]);

    await cancel(job.context, job.record.reference);
    const read = await callTool(job.context, "arr_job_get", { job: job.record.reference });

    expect(projectionOf(read)).toMatchObject({
      status: "cancelled",
      terminal: { status: "cancelled", result: "cancelled" },
      cancellable: false,
    });
    // Cancellation ended the job, so the read had nothing to ask about.
    expect(job.requested).toEqual([]);
  });

  it("keeps a refused cancellation refused when the job is read again", async () => {
    // A rejection is not an ending, so the read does refresh — and the refresh
    // must not hand back a cancellability the application already denied.
    const job = running(acknowledging({ kind: "rejected" }), [
      { record: commandRecord({ status: "started" }) },
    ]);

    await cancel(job.context, job.record.reference);
    const read = await callTool(job.context, "arr_job_get", { job: job.record.reference });

    expect(job.requested).toEqual([commandRoute("sonarr")]);
    expect(projectionOf(read)).toMatchObject({ status: "started", cancellable: false });
  });

  it("answers the settled state when a cancellation lands while a refresh is in flight", async () => {
    // The refresh captures the record before it awaits the upstream read.
    // A failed refresh has nothing new to fold in and answers from what it
    // held — but if a cancellation settles the job in the window the refresh
    // was in flight, "what it held" must mean the store's current record, not
    // the one the refresh captured before that cancellation happened. This
    // covers only that direction: a cancellation racing ahead of a failed
    // refresh, not the reverse.
    const clock = createManualClock(0);
    const state = createWorkflowState({ clock });
    const requested: string[] = [];
    let releaseRefresh: (() => void) | undefined;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let signalRefreshStarted: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      signalRefreshStarted = resolve;
    });
    const context = createTestToolContext({
      environment: allApplicationsEnvironment,
      state,
      fetch: async (url) => {
        requested.push(url);
        if (!/\/command\/[^/]+$/u.test(url)) {
          return jsonResponse({ appName: "Sonarr", version: "9.9.9.9" });
        }
        // Signal that the refresh's upstream read is underway, then hold it
        // open until the test releases it, so the cancellation below settles
        // the job while this refresh is still in flight.
        signalRefreshStarted?.();
        await refreshGate;
        return jsonResponse({ message: "unavailable" }, 503);
      },
    });
    const record = state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started" },
      cancellation: acknowledging({ kind: "accepted" }),
    });

    const read = callTool(context, "arr_job_get", { job: record.reference });
    await refreshStarted;

    // The cancellation settles the job in the store while the refresh above
    // is still awaiting its upstream response.
    await cancel(context, record.reference);
    releaseRefresh?.();
    const result = await read;

    expect(requested).toEqual([commandRoute("sonarr")]);
    expect(projectionOf(result)).toMatchObject({
      status: "cancelled",
      terminal: { status: "cancelled", result: "cancelled" },
      cancellable: false,
    });
    const warning = result.applications[0]?.warnings.join(" ") ?? "";
    expect(warning).toContain("this projection is the state this server last observed");
  });

  it("reports a job that never permitted cancellation as uncancellable", async () => {
    const job = running({ supported: false });

    const result = await cancel(job.context, job.record.reference);

    expect(projectionOf(result).outcome).toBe("uncancellable");
    expect(projectionOf(result).cancellable).toBe(false);
  });

  it("reports an unresolvable reference as stale in either mode, before anything runs", async () => {
    const { context, requested } = harness();

    for (const mode of ["plan", "apply"] as const) {
      const result = await callTool(context, "arr_job_cancel", {
        mode,
        job: "job_neverissuedneverissue",
      });

      expect(result.status, mode).toBe("error");
      expect(
        result.errors.map((error) => error.code),
        mode,
      ).toEqual(["stale_reference"]);
      // Nothing was planned and nothing was applied, so there is no receipt.
      expect(result.mutation?.receipt, mode).toBeUndefined();
    }
    expect(requested).toEqual([]);
  });

  it("discloses the effect in plan mode without cancelling anything", async () => {
    let requests = 0;
    const job = running({
      supported: true,
      request: async () => {
        requests += 1;
        return { kind: "accepted" };
      },
    });

    const result = await callTool(job.context, "arr_job_cancel", {
      mode: "plan",
      job: job.record.reference,
    });

    expect(result.status).toBe("ok");
    expect(requests).toBe(0);
    expect(result.mutation?.plan?.startsWith("pln_")).toBe(true);
    expect(result.mutation?.requestedEffects).toEqual([
      {
        application: "sonarr",
        severity: "consequential",
        summary: `request cancellation of ${command.name}`,
      },
    ]);
    // The plan describes the job and reports no outcome, because nothing has
    // been attempted; the stage is what says so.
    expect(projectionOf(result)).toMatchObject({ stage: "planned", cancellable: true });
    expect(projectionOf(result).outcome).toBeUndefined();
    expect(job.state.jobs.resolve(job.record.reference)).toMatchObject({
      ok: true,
      record: { status: "started" },
    });
  });

  it("predicts no cancellation for a job it already believes uncancellable", async () => {
    const job = running({ supported: false });

    const result = await callTool(job.context, "arr_job_cancel", {
      mode: "plan",
      job: job.record.reference,
    });

    expect(result.mutation?.predictedEffects).toEqual([]);
    expect(result.applications[0]?.warnings).toContain(
      "this job cannot be cancelled; applying the plan will report it as uncancellable",
    );
    // A plan for a job that cannot be cancelled is still a plan: it carries the
    // same planned stage and no outcome, rather than reporting `uncancellable`
    // for a cancellation nobody has requested.
    expect(projectionOf(result)).toMatchObject({ stage: "planned", cancellable: false });
    expect(projectionOf(result).outcome).toBeUndefined();
  });

  it("fails a recorded cancellation plan as stale once the job has ended", async () => {
    let requests = 0;
    const job = running({
      supported: true,
      request: async () => {
        requests += 1;
        return { kind: "accepted" };
      },
    });
    const planned = await callTool(job.context, "arr_job_cancel", {
      mode: "plan",
      job: job.record.reference,
    });
    const planReference = planned.mutation?.plan ?? "";

    job.state.jobs.observe(job.record.reference, { state: "completed" });
    const result = await callTool(job.context, "arr_job_cancel", {
      mode: "apply",
      plan: planReference,
    });

    expect(result.status).toBe("error");
    expect(result.applications[0]?.error?.code).toBe("stale_plan");
    expect(requests).toBe(0);
    expect(result.mutation?.receipt).toBeUndefined();
  });

  it("returns the existing receipt rather than requesting cancellation twice", async () => {
    let requests = 0;
    const job = running({
      supported: true,
      request: async () => {
        requests += 1;
        return { kind: "requested" };
      },
    });

    const first = await cancel(job.context, job.record.reference);
    const second = await cancel(job.context, job.record.reference);

    expect(requests).toBe(1);
    expect(second.mutation?.receipt).toEqual(first.mutation?.receipt);
    expect(second.applications[0]?.warnings.join(" ")).toContain("nothing was sent again");
  });
});

describe("the advice for a job reference that does not resolve", () => {
  const checks =
    "Do not start the work again to get a new reference. Check arr_activity_query, view commands, for it. A command that has finished may no longer be listed. For a search or an import, also check view history for recent grabs or imports. For a rename or a move, read the affected files with arr_library_query. Only an entry newer than the request counts, and it does not show which request made it. A command names no target, so go by when it was queued or started. Entries can move between pages while you read, so read every page twice before taking something as not listed. If nothing shows what became of the work, someone has to check in the application.";
  const person =
    "This server cannot cancel a job without its reference. Someone has to identify it in the application and cancel it there, if the application allows that. Do not start the work again to get a new reference.";
  const exact =
    "Use the job reference exactly as it was returned. Do not start the work again to get a new one.";

  const calls = [
    ["arr_job_get", {}, checks, true],
    ["arr_job_cancel", { mode: "plan" }, person, false],
    ["arr_job_cancel", { mode: "apply" }, person, false],
  ] as const;

  const earlier = "2026-01-01T00:00:00Z";
  const searchId = 90077;

  /**
   * An instance on which this server started one search, and the job it
   * returned. The instance lists that search and what it led to beside an
   * older search of the same name and an older grab.
   */
  async function searched() {
    const given = await upstream();
    // Small enough for a test to have the search's job evicted.
    const clock = systemClock;
    const references = createReferenceStore({ clock, maxDurableEntries: 3 });
    const state: WorkflowState = {
      ...createWorkflowState({ clock }),
      references,
      plans: createPlanStore(references, clock),
      applies: createApplyRecordStore(references, clock),
      jobs: createJobStore(references, clock),
    };
    Object.assign(given.context, { state });
    const target = (await series(given)).reference;

    const requestedAt = Date.now();
    const queued = new Date(requestedAt + 1_000).toISOString();
    const found = new Date(requestedAt + 2_000).toISOString();
    const search = (id: number, at: string) =>
      commandRecord({ id, name: "SeriesSearch", commandName: "Series Search", queued: at });
    const { page, row } = await recordedPages("sonarr", "history");
    const history = page([
      row({
        eventType: "downloadFolderImported",
        id: 9003,
        sourceTitle: "Example.New",
        date: found,
      }),
      row({ eventType: "grabbed", id: 9002, sourceTitle: "Example.New", date: found }),
      row({ eventType: "grabbed", id: 9001, sourceTitle: "Example.Old", date: earlier }),
    ]);
    given.wire.answer = (route, method) => {
      const body =
        route === "history"
          ? history
          : route === `command/${searchId}` || (route === "command" && method === "POST")
            ? search(searchId, queued)
            : route === "command"
              ? [search(90001, earlier), search(searchId, queued)]
              : undefined;
      return body === undefined ? undefined : Promise.resolve(jsonResponse(body));
    };

    const result = await given.run("arr_search_start", {
      target: "sonarr_series",
      mode: "apply",
      series: target,
    });
    expect(given.wire.writes).toEqual(["POST command"]);
    const job = result.mutation?.job;
    if (job === undefined) {
      throw new Error("The search returned no job reference");
    }
    return { given, state, job, requestedAt, queued, found };
  }

  const losses = [
    [
      "a restart",
      "that job reference was issued before this server process started",
      // The instance keeps its state, and this server loses all of its own.
      ({ given }: Awaited<ReturnType<typeof searched>>) =>
        Object.assign(given.context, { state: createWorkflowState() }),
    ],
    [
      "its eviction",
      "this server no longer holds that job reference",
      ({ state, job }: Awaited<ReturnType<typeof searched>>) => {
        expect(state.jobs.resolve(job).ok).toBe(true);
        for (const upstreamId of ["78", "79"]) {
          state.jobs.project({
            application: "sonarr",
            command: { name: command.name, upstreamId },
            observation: { state: "started" },
            cancellation: { supported: false },
          });
        }
      },
    ],
  ] as const;

  it.each(
    losses.flatMap(([loss, message, lose]) =>
      calls.map(
        ([tool, args, remediation, recoverable]) =>
          [tool, args, loss, { message, lose, remediation, recoverable }] as const,
      ),
    ),
  )(
    "has %s %o start nothing again after %s",
    async (tool, args, _loss, { message, lose, remediation, recoverable }) => {
      const before = await searched();
      const { given, job, requestedAt, queued, found } = before;
      lose(before);

      const result = await callTool(given.context, tool, { ...args, job });

      expect(result.errors).toEqual([
        { code: "stale_reference", message, recoverable, remediation },
      ]);
      expect(result.mutation?.receipt).toBeUndefined();
      if (recoverable) {
        // Read as the advice says, by time, the views single out this search.
        const since = (at: unknown) => Date.parse(String(at)) >= requestedAt;
        const commands = await activity(given, { view: "commands" });
        expect(commands.map((row) => row.name)).toEqual(["SeriesSearch", "SeriesSearch"]);
        expect(commands.filter((row) => since(row.queued))).toEqual([
          expect.objectContaining({ id: String(searchId), status: "started", queued }),
        ]);
        const history = await activity(given, { view: "history" });
        expect(history).toHaveLength(3);
        expect(history.filter((row) => since(row.date))).toEqual([
          expect.objectContaining({
            id: "9003",
            eventType: "download_folder_imported",
            title: "Example.New",
            date: found,
          }),
          expect.objectContaining({
            id: "9002",
            eventType: "grabbed",
            title: "Example.New",
            date: found,
          }),
        ]);
      }
      expect(given.wire.writes).toEqual(["POST command"]);
    },
  );

  it("shows a rename whose command is no longer listed in the files it renamed", async () => {
    const given = await upstream();
    const paths = async () =>
      (
        await library(given, {
          view: "episode_files",
          series: (await series(given)).reference,
          detail: "full",
        })
      ).map((row) => row.relativePath);
    const before = await paths();
    const applied = await given.run("arr_library_change", {
      intent: "rename",
      mode: "apply",
      media: (await series(given)).reference,
    });
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["POST command"]);
    const listed = await fixtureBody("sonarr", "command");
    const files = (await fixtureBody("sonarr", "episodefile")) as readonly Record<
      string,
      unknown
    >[];
    const renamed = files.map((file, index) => ({
      ...file,
      relativePath: `Season 01/Example Renamed ${String(index)}.mkv`,
    }));
    given.wire.answer = (route) => {
      const body = route === "command" ? listed : route === "episodefile" ? renamed : undefined;
      return body === undefined ? undefined : Promise.resolve(jsonResponse(body));
    };
    Object.assign(given.context, { state: createWorkflowState() });

    const result = await callTool(given.context, "arr_job_get", { job: applied.mutation?.job });

    expect(result.errors).toEqual([
      {
        code: "stale_reference",
        message: "that job reference was issued before this server process started",
        recoverable: true,
        remediation: checks,
      },
    ]);
    expect((await activity(given, { view: "commands" })).map((row) => row.name)).not.toContain(
      "RenameFiles",
    );
    const after = await paths();
    expect(after).toContain("Season 01/Example Renamed 0.mkv");
    expect(before).not.toContain("Season 01/Example Renamed 0.mkv");
    expect(given.wire.writes).toEqual(["POST command"]);
  });

  it.each(calls)(
    "has %s %o use the reference as it was returned where it was cut short",
    async (tool, args) => {
      const { given, job } = await searched();

      const refused = await callTool(given.context, tool, { ...args, job: job.slice(0, -1) });

      expect(refused.errors).toEqual([
        {
          code: "stale_reference",
          message: "that value was never issued as a job reference by this server",
          recoverable: true,
          remediation: exact,
        },
      ]);
      expect(given.wire.writes).toEqual(["POST command"]);

      const answered = await callTool(given.context, tool, { ...args, job });
      expect(answered.errors).toEqual([]);
      expect(projectionOf(answered).job).toBe(job);
    },
  );
});

describe("job tools over the MCP protocol", () => {
  async function connect(context: ToolContext): Promise<Client> {
    const server = createServer(context, arrToolset);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "tool-jobs-test", version: "1.0.0" });
    closeables.push(client, server);

    await server.connect(serverTransport);
    await client.connect(clientTransport);
    // listTools caches the published output schema, so callTool validates the
    // structured content against exactly what a host would have received.
    await client.listTools();
    return client;
  }

  it("returns schema-conforming structured content for both job tools", async () => {
    const context = harness([{ record: commandRecord({ status: "started" }) }]);
    const record = context.state.jobs.project({
      application: "sonarr",
      command,
      observation: { state: "started", progress: { completed: 1, total: 3 } },
      cancellation: acknowledging({ kind: "requested" }),
    });
    const client = await connect(context.context);

    const read = (await client.callTool({
      name: "arr_job_get",
      arguments: { job: record.reference },
    })) as CallToolResult;
    expect(read.isError).toBe(false);
    expect(
      (read.structuredContent as { applications: Array<{ data: { status: string } }> })
        .applications[0]?.data.status,
    ).toBe("started");
    expect(read.content?.[0]).toMatchObject({ type: "text" });

    const cancelled = (await client.callTool({
      name: "arr_job_cancel",
      arguments: { mode: "apply", job: record.reference },
    })) as CallToolResult;
    expect(cancelled.isError).toBe(false);
    const content = cancelled.structuredContent as {
      status: string;
      mutation?: { receipt?: { reference: string; state: string } };
      applications: Array<{ data: { outcome: string } }>;
    };
    expect(content.status).toBe("ok");
    expect(content.applications[0]?.data.outcome).toBe("cancellation_requested");
    expect(content.mutation?.receipt?.reference.startsWith("apl_")).toBe(true);
    // The read refreshed the running job; the cancellation contacted nothing of
    // its own, because the request it sends is the one the job was minted with.
    expect(context.requested).toEqual([commandRoute("sonarr")]);
  });
});
