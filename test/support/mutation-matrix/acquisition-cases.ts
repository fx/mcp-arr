import { expect } from "vitest";
import { type ApplicationId, describeApplication } from "../../../src/applications.js";
import { withheldTextMarker } from "../../../src/http/secrets.js";
import { findToolDefinition, type ToolDefinition } from "../../../src/tools/definitions.js";
import type { ToolContext } from "../../../src/tools/dispatch.js";
import type {
  ReleaseGrabResultData,
  ReleaseSearchResult,
} from "../../../src/tools/schemas/acquisition-results.js";
import { instanceEnvironment, startFixtureInstance } from "../instance-server.js";
import { jsonResponse } from "../library.js";
import { createTestToolContext } from "../tool-context.js";
import { call, onlyOutcome } from "./activity-cases.js";
import type { ServedPair } from "./model.js";

/**
 * The mutation cases of a release grab, each one runnable on its own against a
 * stand-in it starts and closes. The application comes from the pair the
 * matrix runs it for, and every release from a search made first.
 */

const search = findToolDefinition("arr_release_search") as ToolDefinition;
const grab = findToolDefinition("arr_release_grab") as ToolDefinition;

/** A made-up key, which each instance here is configured with. */
const configuredKey = "made-up-key-7";

/** The search each application's releases come from, given the media reference it names. */
const searchOf: Readonly<
  Record<ApplicationId, { kind?: string; args(media: string): Record<string, unknown> }>
> = {
  sonarr: { kind: "episode", args: (episode) => ({ target: "sonarr_episode", episode }) },
  radarr: { kind: "movie", args: (movie) => ({ target: "radarr_movie", movie }) },
  lidarr: { kind: "album", args: (album) => ({ target: "lidarr_album", album }) },
  prowlarr: { args: () => ({ target: "prowlarr_aggregate", term: "example" }) },
};

/** The first release a search publishes, whose reference a grab names. */
async function firstRelease(context: ToolContext, application: ApplicationId) {
  const { kind, args } = searchOf[application];
  const media =
    kind === undefined
      ? ""
      : context.state.references.mint({
          kind: "media",
          applications: [application],
          payload: () => ({
            kind: "domain",
            snapshot: { upstreamId: "1", fingerprint: "example", detail: { kind } },
          }),
        }).reference;
  const result = await call(search, context, args(media));
  expect(JSON.stringify(result)).not.toContain(configuredKey);
  const [release] = (onlyOutcome(result).data as ReleaseSearchResult).releases;
  if (release === undefined) {
    throw new Error(`Expected ${application} to answer a release`);
  }
  return release;
}

/** An answer whose every release is titled with the configured key. */
async function quotingKey(response: Response): Promise<Response> {
  const body: unknown = JSON.parse(await response.text(), (_, value) =>
    typeof value?.guid === "string" && "title" in value
      ? { ...value, title: `Example Release ${configuredKey}` }
      : value,
  );
  return jsonResponse(body, response.status);
}

/**
 * Withholds whole a release's title that quotes the configured key, from the
 * search, the plan's effects, and the apply's, and keeps the key out of the
 * refusal of a grab.
 */
export async function redaction({ application }: ServedPair): Promise<void> {
  const instance = await startFixtureInstance(application, { apiKey: configuredKey });
  const route = `${describeApplication(application).apiBasePath}/${application === "prowlarr" ? "search" : "release"}`;
  const posted: string[] = [];
  let refusing = false;
  try {
    const context = createTestToolContext({
      environment: instanceEnvironment([instance]),
      fetch: async (input, init) => {
        if (init.method !== "GET") {
          posted.push(`${init.method} ${new URL(input).pathname}`);
          if (refusing) {
            return jsonResponse({ message: `refused for ${configuredKey}` }, 400);
          }
        }
        const response = await fetch(input, init);
        return response.ok ? quotingKey(response) : response;
      },
    });
    const effects = [
      {
        application,
        severity: "consequential",
        summary: `send ${withheldTextMarker} to the download client`,
      },
    ];

    const release = await firstRelease(context, application);
    expect(release.title).toBe(withheldTextMarker);
    const planned = await call(grab, context, { mode: "plan", releases: [release.reference] });
    expect(planned.mutation).toMatchObject({
      requestedEffects: effects,
      predictedEffects: effects,
    });
    expect(posted).toEqual([]);

    const applied = await call(grab, context, { mode: "apply", plan: planned.mutation?.plan });
    expect(applied.mutation?.requestedEffects).toEqual(effects);
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    for (const result of [planned, applied]) {
      const { releases } = onlyOutcome(result).data as ReleaseGrabResultData;
      expect(releases.map(({ title }) => title)).toEqual([withheldTextMarker]);
    }
    expect(posted).toEqual([`POST ${route}`]);
    expect(instance.grabs).toHaveLength(1);

    refusing = true;
    const { reference } = await firstRelease(context, application);
    const refused = await call(grab, context, { mode: "apply", releases: [reference] });
    // The refusal quoting the key really answered this grab, once.
    expect(posted).toEqual([`POST ${route}`, `POST ${route}`]);
    expect(instance.grabs).toHaveLength(1);
    expect(onlyOutcome(refused).error?.code).toBe("upstream_rejection");
    expect(refused.mutation?.receipt?.state).toBe("failed");

    for (const result of [planned, applied, refused]) {
      expect(JSON.stringify(result)).not.toContain(configuredKey);
    }
  } finally {
    await instance.close();
  }
}
