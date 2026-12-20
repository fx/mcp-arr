import { beforeAll, describe, expect, it } from "vitest";
import { observationForJob } from "../src/adapters/acquisition/commands.js";
import {
  type CommandRefresh,
  commandGoneWarning,
  commandRecordRoute,
  readCommandRecord,
} from "../src/adapters/jobs.js";
import type { ApplicationId } from "../src/applications.js";
import { normalizeJobStatus, type UpstreamCommandObservation } from "../src/state/jobs.js";
import { activityFixture } from "./support/activity.js";
import { jsonResponse, libraryHarness, type UpstreamCall } from "./support/library.js";
import { testApiKeys } from "./support/tool-context.js";

/**
 * The refresh a job read performs, exercised against the recorded command
 * responses of every application.
 *
 * The single-command route answers with one element of the same collection the
 * `command` list route answers with, so these tests serve a recorded record
 * rather than a body invented here: what a job refresh reads is exactly what
 * the instance was observed to send.
 */

const applications: readonly ApplicationId[] = ["sonarr", "radarr", "lidarr", "prowlarr"];

interface RecordedCommand {
  readonly id: number;
  readonly status?: string;
  readonly result?: string;
  readonly message?: string | null;
  readonly trigger?: string;
  readonly body?: Record<string, unknown>;
}

const recorded = new Map<ApplicationId, readonly RecordedCommand[]>();

beforeAll(async () => {
  for (const application of applications) {
    recorded.set(application, await activityFixture<RecordedCommand[]>(application, "command"));
  }
});

function commandOf(application: ApplicationId, index = 0): RecordedCommand {
  const command = recorded.get(application)?.[index];
  if (command === undefined) {
    throw new Error(`The recorded ${application} command list has no entry ${index}`);
  }
  return command;
}

interface Instance {
  readonly calls: readonly UpstreamCall[];
  read(upstreamId: string, expectedName?: string): Promise<CommandRefresh>;
}

function serving(application: ApplicationId, respond: (call: UpstreamCall) => Response): Instance {
  const harness = libraryHarness(application, respond);
  return {
    calls: harness.calls,
    read: (upstreamId, expectedName) =>
      readCommandRecord(harness.client, application, upstreamId, expectedName),
  };
}

/** Narrows a refresh to the observation it carried, failing the test if it did not. */
function observationOf(refresh: CommandRefresh, label = ""): UpstreamCommandObservation {
  if (refresh.status !== "observed") {
    throw new Error(`Expected an observation${label === "" ? "" : ` from ${label}`}`);
  }
  return refresh.observation;
}

describe("commandRecordRoute", () => {
  it("names one command under the shared command route", () => {
    expect(commandRecordRoute("887726")).toBe("command/887726");
  });

  it("encodes an identifier that is not a plain integer", () => {
    // The job store keeps the identifier as a string so a GUID would fit, and
    // the identifier reaches this route from an upstream response rather than
    // from a constant, so it is never assumed to be path-safe.
    expect(commandRecordRoute("a b/c")).toBe("command/a%20b%2Fc");
  });
});

describe("readCommandRecord", () => {
  it("reads each application's own command route and reports its state", async () => {
    for (const application of applications) {
      const command = commandOf(application);
      const instance = serving(application, () => jsonResponse(command));

      const refresh = await instance.read(String(command.id));

      const apiVersion = application === "lidarr" || application === "prowlarr" ? "v1" : "v3";
      expect(instance.calls[0]?.url.pathname, application).toBe(
        `/api/${apiVersion}/command/${command.id}`,
      );
      const observation = observationOf(refresh, application);
      expect(observation.state, application).toBe(command.status);
      expect(observation.result, application).toBe(command.result);
      // No application supplies a count, so nothing populates the published
      // `{completed, total}` pair.
      expect(observation.progress, application).toBeUndefined();
    }
  });

  it("normalizes a completed command's result into a terminal status", async () => {
    // Sonarr and Radarr report a separate result beside the state; Prowlarr was
    // observed to send no result field at all, and a completed command with no
    // result is still a completed command.
    const command = commandOf("sonarr", 1);
    const instance = serving("sonarr", () => jsonResponse(command));

    const observation = observationOf(await instance.read(String(command.id)));

    expect(command.result).toBe("successful");
    expect(normalizeJobStatus(observation.state, observation.result)).toBe("completed");
  });

  it("keeps a completed command that reports no result at all a completion", async () => {
    // Prowlarr sends no `result` field on any command it answers. An absent
    // result is that application saying the command finished and nothing more,
    // which is still a completion — and it must stay one, because the reading
    // below turns on the difference between saying nothing and declining to
    // answer.
    const command = commandOf("prowlarr");
    const instance = serving("prowlarr", () => jsonResponse(command));

    const observation = observationOf(await instance.read(String(command.id)));

    expect(command.status).toBe("completed");
    expect(command.result).toBeUndefined();
    expect(observation.result).toBeUndefined();
    expect(normalizeJobStatus(observation.state, observation.result)).toBe("completed");
  });

  it("does not turn a result the application would not state into a success", async () => {
    // Observed live: the same Sonarr command answered `completed / successful`
    // and, minutes later, `completed / unknown`. Reading the second answer as a
    // completion would publish a success the application refused to state, and
    // a completion is terminal, so nothing would ever revisit it.
    const command = { ...commandOf("sonarr", 1), result: "unknown" };
    const instance = serving("sonarr", () => jsonResponse(command));

    const observation = observationOf(await instance.read(String(command.id)));

    expect(observation.result).toBe("unknown");
    expect(normalizeJobStatus(observation.state, observation.result)).toBe("unknown");
  });

  it("keeps the command's own payload, trigger, and identity out of the observation", async () => {
    const command = commandOf("sonarr");
    const instance = serving("sonarr", () => jsonResponse(command));

    const observation = observationOf(await instance.read(String(command.id)));

    // The recorded response really does carry both, so this is a value that was
    // dropped rather than one that was never there.
    expect(command.body?.name).toBe("RefreshSeries");
    expect(command.trigger).toBe("manual");
    expect(Object.keys(observation).sort()).toEqual(["result", "state", "warnings"]);
    expect(JSON.stringify(observation)).not.toContain("manual");
    expect(JSON.stringify(observation)).not.toContain("updateScheduledTask");
  });

  it("reads a running command whose only progress signal is a sentence without carrying the sentence", async () => {
    // The one progress signal any of them was observed to send is this
    // free-text message. Nothing parses "1 of 1" out of it into the published
    // `{completed, total}` pair — and on a command that is still running,
    // nothing files it as a warning either. A job is refreshed on every read,
    // so a message that changes per poll would otherwise accumulate one line of
    // prose at a time under a channel that means something needs attention.
    const command = { ...commandOf("sonarr"), message: "Processing file 1 of 1" };
    const instance = serving("sonarr", () => jsonResponse(command));

    const observation = observationOf(await instance.read(String(command.id)));

    expect(command.status).toBe("started");
    expect(observation.progress).toBeUndefined();
    expect(observation.warnings).toEqual([]);
    expect(JSON.stringify(observation)).not.toContain("Processing file");
  });

  it("keeps the sentence that explains why a command ended badly", async () => {
    // A terminal reading happens once — a job that has ended is never
    // refreshed again — and on a failed command the instance's own sentence is
    // the only account of why. Dropping it there would leave `failed` with no
    // explanation attached, permanently, which is the one place the message is
    // worth more than the noise it costs.
    const command = {
      ...commandOf("sonarr", 1),
      status: "failed",
      result: "unsuccessful",
      message: "Search failed: no indexer answered",
    };
    const instance = serving("sonarr", () => jsonResponse(command));

    const observation = observationOf(await instance.read(String(command.id)));

    expect(normalizeJobStatus(observation.state, observation.result)).toBe("failed");
    expect(observation.warnings).toEqual(["Search failed: no indexer answered"]);
  });

  it("attaches no sentence to a command that ended successfully", async () => {
    // Live Radarr answers exactly this: `completed / successful` carrying "RSS
    // Sync Completed. Reports found: 100, Reports grabbed: 0". A caller told
    // the job succeeded does not also need a warning about it.
    const command = {
      ...commandOf("radarr"),
      status: "completed",
      result: "successful",
      message: "RSS Sync Completed. Reports found: 100, Reports grabbed: 0",
    };
    const instance = serving("radarr", () => jsonResponse(command));

    const observation = observationOf(await instance.read(String(command.id)));

    expect(normalizeJobStatus(observation.state, observation.result)).toBe("completed");
    expect(observation.warnings).toEqual([]);
    expect(JSON.stringify(observation)).not.toContain("Reports found");
  });

  it("drops the command's sentence by value, not the channel it travels in", () => {
    // The shared command reader emits only the message today, so this is the
    // guard for the day it emits something else as well: a truncation or
    // redaction notice reaching a caller from a search start but vanishing on
    // every job read would be a difference nothing else here would catch.
    const observation = {
      state: "started",
      warnings: ["Processing file 1 of 1", "a notice this reader gained later"],
    } as const;

    expect(observationForJob(observation, "Processing file 1 of 1").warnings).toEqual([
      "a notice this reader gained later",
    ]);
  });

  it("treats a command the application no longer holds as an observation, not a failure", async () => {
    for (const application of applications) {
      const instance = serving(application, () => jsonResponse({ message: "not found" }, 404));

      const observation = observationOf(await instance.read("999999999"), application);

      // No state at all, which the job store normalizes to `unknown`.
      expect(observation.state, application).toBeUndefined();
      expect(normalizeJobStatus(observation.state), application).toBe("unknown");
      expect(observation.warnings, application).toEqual([commandGoneWarning]);
    }
  });

  it("reports an instance it could not reach as a failure that learned nothing", async () => {
    const instance = serving("sonarr", () => jsonResponse({ message: "broken" }, 503));

    const refresh = await instance.read("77");

    if (refresh.status !== "unreachable") {
      throw new Error("Expected an unreachable instance");
    }
    expect(refresh.failure.kind).toBe("unexpected-response");
    expect(refresh.failure.message).toContain("sonarr");
    expect(refresh.failure.message).not.toContain(testApiKeys.sonarr);
  });

  it("keeps a refused API key apart from an instance it could not reach", async () => {
    // An operator who rotates a key mid-job must be able to learn that the key
    // is being refused. Reported as an outage it would read as a blip worth
    // polling through, and polling is exactly what will never fix it.
    const instance = serving("sonarr", () => jsonResponse({ message: "Unauthorized" }, 401));

    const refresh = await instance.read("77");

    if (refresh.status !== "refused") {
      throw new Error("Expected a refused refresh");
    }
    expect(refresh.failure.kind).toBe("authentication");
    expect(refresh.failure.message).toContain("API key");
    expect(refresh.failure.message).not.toContain(testApiKeys.sonarr);
  });

  it("keeps a request the instance rejected as invalid apart from an outage too", async () => {
    // Same reasoning as a refused key: the instance answered, and what it said
    // is that this request is wrong. That is not an outage to wait out.
    const instance = serving("sonarr", () => jsonResponse({ message: "Bad Request" }, 400));

    const refresh = await instance.read("77");

    expect(refresh.status).toBe("refused");
    expect(refresh.status === "refused" && refresh.failure.kind).toBe("validation");
  });

  it("rejects a different command id even without an expected name", async () => {
    const instance = serving("lidarr", () => jsonResponse({ id: 78, status: "completed" }));
    expect(await instance.read("77")).toMatchObject({
      status: "unreachable",
      failure: { kind: "unexpected-response" },
    });
  });

  it("checks the recorded Lidarr command's machine and display names together", async () => {
    const command = commandOf("lidarr");
    const instance = serving("lidarr", () => jsonResponse(command));
    const id = String(command.id);
    expect(observationOf(await instance.read(id, "RefreshMonitoredDownloads")).state).toBe(
      command.status,
    );
    expect(await instance.read(id, "ManualImport")).toMatchObject({
      status: "unreachable",
      failure: { kind: "unexpected-response" },
    });
  });

  it.each([
    { id: 78 },
    { name: "RefreshArtist" },
    { commandName: "Refresh Artist" },
    { body: { name: "RefreshArtist" } },
    { body: { name: 42 } },
    { body: "bad" },
  ])("rejects conflicting or unreadable command identity (%j)", async (fields) => {
    const command = {
      id: 77,
      name: "ManualImport",
      commandName: "Manual Import",
      body: { name: "ManualImport" },
      status: "completed",
      ...fields,
    };
    const instance = serving("lidarr", () => jsonResponse(command));
    expect(await instance.read("77", "ManualImport")).toMatchObject({
      status: "unreachable",
      failure: { kind: "unexpected-response" },
    });
  });

  it.each([{}, { name: null, commandName: " ", body: null }, { body: { name: "manualImport" } }])(
    "accepts a matching id when labels are absent or agree (%j)",
    async (fields) => {
      const command = { id: 77, status: "completed", ...fields };
      const instance = serving("lidarr", () => jsonResponse(command));
      expect(observationOf(await instance.read("77", "ManualImport")).state).toBe("completed");
    },
  );

  it("reports an unreadable command record as a failure rather than as no state", async () => {
    // A body this server cannot read is not evidence the command has ended, and
    // reading it as an absent state would degrade a running job to `unknown`.
    const instance = serving("sonarr", () => jsonResponse({ status: "started" }));

    const refresh = await instance.read("77");

    expect(refresh.status).toBe("unreachable");
  });
});
