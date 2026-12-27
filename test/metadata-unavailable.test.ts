import { describe, expect, it } from "vitest";
import { createAdapterRegistry } from "../src/adapters/registry.js";
import type { ApplicationId } from "../src/applications.js";
import { parseEnvironment } from "../src/config/environment.js";
import { isUpstreamError } from "../src/http/errors.js";
import {
  createToolError,
  toolErrorForThrown,
  toolErrorPolicy,
  toolErrorProvesNoEffect,
} from "../src/tools/errors.js";
import {
  allApplicationsEnvironment,
  applicationForUrl,
  jsonResponse,
  lidarrEnvironment,
} from "./support/tool-context.js";

/**
 * A failing metadata service behind a reachable Lidarr.
 *
 * Lidarr 3.1.6.5079 raises every metadata-service failure as a
 * `SkyHookException`, which its error pipeline answers with 503 and a body of
 * `{ message, description }` — the message naming its metadata service and the
 * description the exception's whole trace. No live instance can be made to
 * fail that way on request, so the bodies here are built from the messages in
 * that source; the classification is what is under test, and it reads nothing
 * else.
 */

const trace =
  "NzbDrone.Core.MetadataSource.SkyHook.SkyHookException: example trace\n   at Example.Frame()";

const qualifying = [
  "Search for 'example' failed. Unable to communicate with LidarrAPI. example detail",
  "Search for 'example' failed. Invalid response received from LidarrAPI. example detail",
  "Search for 'example' failed. LidarrAPI Temporarily Unavailable (503)",
  "Unable to communicate with LidarrAPI. Service temporarily unavailable (503).",
] as const;

/** A thrown failure from one application answering every request with this. */
async function failureFrom(application: ApplicationId, answer: () => Response): Promise<unknown> {
  const registry = createAdapterRegistry(
    parseEnvironment({ ...allApplicationsEnvironment, ...lidarrEnvironment }),
    {
      fetch: async (url) => {
        expect(applicationForUrl(url)).toBe(application);
        return answer();
      },
    },
  );
  const client = registry.adapter(application)?.client;
  if (client === undefined) {
    throw new Error(`${application} is not configured`);
  }
  try {
    await client.get("artist/lookup", { term: "example" });
  } catch (error) {
    return error;
  }
  throw new Error("Expected the request to fail");
}

function lidarrError(message: string) {
  return jsonResponse({ message, description: trace }, 503);
}

describe("a failing Lidarr metadata service", () => {
  it.each(qualifying)("is reported as metadata_unavailable for %s", async (message) => {
    const thrown = await failureFrom("lidarr", () => lidarrError(message));

    expect(isUpstreamError(thrown) ? thrown.kind : undefined).toBe("metadata-unavailable");
    const error = toolErrorForThrown(thrown);
    expect(error.code).toBe("metadata_unavailable");
    expect(error.application).toBe("lidarr");
    expect(error.recoverable).toBe(true);
    // Nothing of the body reaches the result: not the message, not the trace,
    // not even the service name the classification read.
    const published = JSON.stringify(error);
    expect(published).not.toContain("example detail");
    expect(published).not.toContain("SkyHook");
    expect(published).not.toContain("LidarrAPI");
    expect(published).not.toContain("Search for");
    expect(error.message).toBe(
      "lidarr: the request to artist/lookup failed because the instance's metadata service is unavailable (status 503)",
    );
  });

  it("reports any other 503 as an unavailable application, and another status by its own code", async () => {
    const answers: readonly (() => Response)[] = [
      () => new Response(null, { status: 503 }),
      () => new Response("<html>Service Unavailable</html>", { status: 503 }),
      () => jsonResponse({ message: "Database is locked", description: trace }, 503),
      () => jsonResponse({ description: "LidarrAPI" }, 503),
      () => jsonResponse(["LidarrAPI"], 503),
    ];
    for (const [index, answer] of answers.entries()) {
      const thrown = await failureFrom("lidarr", answer);
      expect(isUpstreamError(thrown) ? thrown.kind : undefined, `answer ${index}`).toBe(
        "unavailable",
      );
      expect(toolErrorForThrown(thrown).code, `answer ${index}`).toBe("unavailable_application");
    }
    // The same body behind another status is not this answer either.
    const other = await failureFrom("lidarr", () =>
      jsonResponse({ message: qualifying[0], description: trace }, 500),
    );
    expect(toolErrorForThrown(other).code).toBe("unexpected_response");
  });

  it("is read only for Lidarr: the same answer from Sonarr or Radarr is reported as unavailable", async () => {
    for (const application of ["sonarr", "radarr"] as const) {
      const thrown = await failureFrom(application, () => lidarrError(qualifying[0]));
      expect(isUpstreamError(thrown) ? thrown.kind : undefined, application).toBe("unavailable");
      const error = toolErrorForThrown(thrown);
      expect(error.code, application).toBe("unavailable_application");
      expect(error.message, application).toBe(
        `${application}: the request to artist/lookup was answered as unavailable (status 503)`,
      );
    }
  });

  it("has the policy the error contract states", () => {
    const policy = toolErrorPolicy("metadata_unavailable");
    expect(policy.recoverable).toBe(true);
    // The instance was reached and may have acted on part of the request.
    expect(toolErrorProvesNoEffect("metadata_unavailable")).toBe(false);
    expect(policy.remediation).toContain("retry later");
    expect(policy.remediation).toContain("MusicBrainz id");
    expect(
      createToolError({ code: "metadata_unavailable", message: "lidarr: example" }).remediation,
    ).toBe(policy.remediation);
  });
});
