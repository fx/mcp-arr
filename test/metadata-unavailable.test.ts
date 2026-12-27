import { describe, expect, it } from "vitest";
import { createAdapterRegistry } from "../src/adapters/registry.js";
import { type MediaApplication, mediaApplicationIds } from "../src/applications.js";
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
 * A failing metadata service behind a reachable application.
 *
 * Sonarr 4.0.19.2979, Radarr 6.3.0.10514, and Lidarr 3.1.6.5079 raise a failure
 * of the service as a `SkyHookException`, which their error pipeline answers
 * with 503 and a body of `{ message, description }` — the message naming the
 * service and the description the exception's whole trace. No live instance can
 * be made to fail that way on request, so the bodies here are built from the
 * messages in that source; the classification is what is under test, and it
 * reads nothing else.
 */

const trace =
  "NzbDrone.Core.MetadataSource.SkyHook.SkyHookException: example trace\n   at Example.Frame()";

/** The route each application looks a title up on, and its messages for a failed service. */
const applications = {
  sonarr: {
    route: "series/lookup",
    qualifying: [
      "Search for 'example' failed. Unable to communicate with SkyHook. example detail",
      "Search for 'example' failed. Invalid response received from SkyHook. example detail",
    ],
  },
  radarr: {
    route: "movie/lookup",
    qualifying: [
      "Search for 'example' failed. Unable to communicate with RadarrAPI. example detail",
      "Search for 'example' failed. Invalid response received from RadarrAPI. example detail",
    ],
  },
  lidarr: {
    route: "artist/lookup",
    qualifying: [
      "Search for 'example' failed. Unable to communicate with LidarrAPI. example detail",
      "Search for 'example' failed. Invalid response received from LidarrAPI. example detail",
      "Search for 'example' failed. LidarrAPI Temporarily Unavailable (503)",
      "Unable to communicate with LidarrAPI. Service temporarily unavailable (503).",
    ],
  },
} as const satisfies Readonly<
  Record<MediaApplication, { readonly route: string; readonly qualifying: readonly string[] }>
>;

const later = "The application's metadata source is failing; retry later";
const hints: Readonly<Record<MediaApplication, string>> = {
  sonarr: `${later}, or look the title up by its TVDB id (tvdb:<id>), which Sonarr answers from its own library for a title it holds.`,
  radarr: `${later}.`,
  lidarr: `${later}, or look the title up by its MusicBrainz id (lidarr:<id>), which Lidarr answers from its own library for a title it holds.`,
};

const phrases = mediaApplicationIds.flatMap((application) =>
  applications[application].qualifying.map((message) => [application, message] as const),
);

/**
 * A thrown failure from one application answering its title lookup with this,
 * once that lookup is shown to be the one request the answer was served to.
 */
async function failureFrom(
  application: MediaApplication,
  answer: () => Response,
): Promise<unknown> {
  const { route } = applications[application];
  const served: (readonly [string, string])[] = [];
  const registry = createAdapterRegistry(
    parseEnvironment({ ...allApplicationsEnvironment, ...lidarrEnvironment }),
    {
      fetch: async (url) => {
        const answered = answer();
        const asked = new URL(url).pathname.replace(/^.*?\/api\/v\d\//u, "");
        served.push([applicationForUrl(url), asked]);
        return answered;
      },
    },
  );
  const client = registry.adapter(application)?.client;
  if (client === undefined) {
    throw new Error(`${application} is not configured`);
  }
  const thrown = await client.get(route, { term: "example" }).then(
    () => {
      throw new Error("Expected the request to fail");
    },
    (error: unknown) => error,
  );
  // Checked out here, since an error thrown while fetching reads as an unreachable instance.
  expect(served).toEqual([[application, route]]);
  return thrown;
}

const failed = (message: string) => () => jsonResponse({ message, description: trace }, 503);

/** Asserts that a 503 keeps the code of an unavailable application, with nothing of its body. */
function expectUnavailable(thrown: unknown, application: MediaApplication): void {
  expect(isUpstreamError(thrown) ? thrown.kind : undefined).toBe("unavailable");
  expect(toolErrorForThrown(thrown)).toEqual({
    code: "unavailable_application",
    message: `${application}: the request to ${applications[application].route} was answered as unavailable (status 503)`,
    application,
    recoverable: true,
    remediation:
      "Wait before retrying. If it keeps failing, the application's operator has to check it.",
  });
}

describe("a failing metadata service", () => {
  it.each(phrases)(
    "is reported as metadata_unavailable for %s: %s",
    async (application, message) => {
      const thrown = await failureFrom(application, failed(message));

      expect(isUpstreamError(thrown) ? thrown.kind : undefined).toBe("metadata-unavailable");
      // The whole error, so nothing of the body reaches it: not the message, not
      // the trace, not even the service name the classification read.
      expect(toolErrorForThrown(thrown)).toEqual({
        code: "metadata_unavailable",
        message: `${application}: the request to ${applications[application].route} failed because the instance's metadata service is unavailable (status 503)`,
        application,
        recoverable: true,
        remediation: hints[application],
      });
    },
  );

  it.each(mediaApplicationIds)(
    "reports any other 503 of %s as an unavailable application, and another status by its own code",
    async (application) => {
      const [message] = applications[application].qualifying;
      const answers: readonly (() => Response)[] = [
        () => new Response(null, { status: 503 }),
        () => new Response("<html>Service Unavailable</html>", { status: 503 }),
        () => new Response(message, { status: 503 }),
        failed("Database is locked"),
        () => jsonResponse({ message: "example", description: message }, 503),
        () => jsonResponse({ description: message }, 503),
        () => jsonResponse([message], 503),
      ];
      for (const answer of answers) {
        expectUnavailable(await failureFrom(application, answer), application);
      }
      // The same body behind another status is not this answer either.
      const { route } = applications[application];
      const answeredWith = async (status: number) =>
        toolErrorForThrown(
          await failureFrom(application, () =>
            jsonResponse({ message, description: trace }, status),
          ),
        );
      expect(await answeredWith(500)).toEqual({
        code: "unexpected_response",
        message: `${application}: the request to ${route} returned an unexpected response (status 500)`,
        application,
        recoverable: false,
        remediation:
          "The application's operator has to check its version and the address this server uses for it.",
      });
      expect(await answeredWith(502)).toEqual({
        code: "unavailable_application",
        message: `${application}: the request to ${route} was answered as unavailable (status 502)`,
        application,
        recoverable: true,
        remediation:
          "Wait before retrying. If it keeps failing, the application's operator has to check it.",
      });
    },
  );

  it.each([
    ["sonarr", "SkyHook"],
    ["radarr", "RadarrAPI"],
  ] as const)(
    "is not read from a term %s was searched for that names the service",
    async (application, service) => {
      for (const message of [
        `Search for '${service}' failed. Database is locked`,
        `Search for 'Unable to communicate with ${service}.' failed. Database is locked`,
        `Search for 'Invalid response received from ${service}.' failed. Database is locked`,
      ]) {
        expectUnavailable(await failureFrom(application, failed(message)), application);
      }
    },
  );

  it.each(
    phrases.flatMap(([owner, message]) =>
      mediaApplicationIds
        .filter((application) => application !== owner)
        .map((application) => [application, owner, message] as const),
    ),
  )("is not read by %s from what %s says: %s", async (application, _owner, message) => {
    expectUnavailable(await failureFrom(application, failed(message)), application);
  });

  it("has the policy the error contract states", () => {
    const policy = toolErrorPolicy("metadata_unavailable");
    expect(policy.recoverable).toBe(true);
    // The instance was reached and may have acted on part of the request.
    expect(toolErrorProvesNoEffect("metadata_unavailable")).toBe(false);
    // An error that names no application names no lookup either.
    expect(createToolError({ code: "metadata_unavailable", message: "example" }).remediation).toBe(
      `${later}.`,
    );
  });
});
