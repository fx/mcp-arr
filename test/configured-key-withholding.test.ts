import { beforeAll, describe, expect, it } from "vitest";
import { mapReleaseBase } from "../src/adapters/acquisition/parse.js";
import { mapCandidate } from "../src/adapters/import/candidates.js";
import { withholdSecrets } from "../src/http/secrets.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolResult } from "../src/tools/results.js";
import { activityFixture } from "./support/activity.js";
import { createTestToolContext, jsonResponse, testApiKeys } from "./support/tool-context.js";

/**
 * Configured API keys kept out of every free text an instance writes.
 *
 * Each key here is shorter than the generic 32-character shape, so no
 * credential pattern would catch it: only the exact configured value can. One
 * application's key is planted in another's answers, because an instance can
 * quote any of them.
 */

const activityTool = findToolDefinition("arr_activity_query") as ToolDefinition;

/** Radarr's key, written into Sonarr's answers. */
const key = testApiKeys.radarr;

/** The fields an instance writes sentences and titles in. */
const freeText = new Set(["title", "sourceTitle", "message", "messages", "errorMessage"]);

/** Those, and the labels a release or an import candidate is scrubbed in. */
const labelled = new Set([...freeText, "reason", "indexer", "releaseGroup", "name"]);

/**
 * The names an activity view publishes as labels: quality and language names,
 * indexers and download clients, history data, a health check's source, a
 * command's name and trigger, and a volume's label. Dates are left out.
 */
const activityLabels = new Set([
  "name",
  "commandName",
  "indexer",
  "downloadClient",
  "reason",
  "releaseGroup",
  "source",
  "trigger",
  "label",
]);

/** Every string under the given field names, in every record, with the key appended. */
function planted(value: unknown, fields: ReadonlySet<string>, field?: string): unknown {
  if (typeof value === "string") {
    return field !== undefined && fields.has(field) ? `${value} ${key}` : value;
  }
  if (Array.isArray(value)) {
    return value.map((member) => planted(member, fields, field));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, member]) => [name, planted(member, fields, name)]),
    );
  }
  return value;
}

const routes = ["queue", "history", "blocklist", "health", "command", "diskspace"] as const;
const texts = new Map<string, unknown>();
const labels = new Map<string, unknown>();

beforeAll(async () => {
  const status = await activityFixture("sonarr", "system/status");
  texts.set("system/status", status);
  labels.set("system/status", status);
  for (const route of routes) {
    const recorded = await activityFixture("sonarr", route);
    texts.set(route, planted(recorded, freeText));
    labels.set(route, planted(recorded, activityLabels));
  }
});

async function activity(
  view: string,
  bodies: ReadonlyMap<string, unknown>,
): Promise<ToolResult<unknown>> {
  const context = createTestToolContext({
    fetch: async (url) => {
      const route = new URL(url).pathname.replace(/^.*\/api\/v3\//u, "");
      const body = bodies.get(route);
      return body === undefined ? jsonResponse({ message: "not found" }, 404) : jsonResponse(body);
    },
  });
  const parsed = activityTool.inputSchema.safeParse({
    view,
    detail: "full",
    applications: ["sonarr"],
  });
  if (!parsed.success) {
    throw new Error(`Arguments rejected: ${parsed.error.message}`);
  }
  const result = await activityTool.handle(context, parsed.data);
  expect(activityTool.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

describe("arr_activity_query", () => {
  for (const view of ["queue", "history", "blocklist", "health", "commands"]) {
    it(`withholds a configured key from the titles and messages of the ${view} view`, async () => {
      const result = await activity(view, texts);

      expect(result.applications[0]?.status, view).toBe("ok");
      const published = JSON.stringify(result);
      expect(published, view).not.toContain(key);
      expect(published, view).toContain("[redacted key]");
    });
  }

  for (const view of ["queue", "history", "blocklist", "health", "commands", "disk_space"]) {
    it(`withholds a configured key from the labels of the ${view} view`, async () => {
      const result = await activity(view, labels);

      expect(result.applications[0]?.status, view).toBe("ok");
      const published = JSON.stringify(result);
      expect(published, view).not.toContain(key);
      expect(published, view).toContain("[redacted key]");
    });
  }
});

describe("the release and import labels", () => {
  const withhold = (text: string, marker?: string) => withholdSecrets(text, [key], marker);

  it("withholds a configured key from a release's rejections and labels", async () => {
    const [release] = (await activityFixture<Record<string, unknown>[]>("sonarr", "release")).map(
      (record) => planted(record, labelled) as Parameters<typeof mapReleaseBase>[0],
    );
    if (release === undefined) {
      throw new Error("The recorded release search holds no release");
    }

    const mapped = mapReleaseBase(
      { ...release, rejections: [`Refused with ${key}`] },
      { detail: "full", decided: true, withhold },
    );

    const published = JSON.stringify({ ...mapped, title: undefined });
    expect(published).not.toContain(key);
    expect(mapped.decision?.rejections[0]?.reason).toContain("[redacted key]");
  });

  it("withholds a configured key from an import candidate's rejections and labels", async () => {
    const [candidate] = (
      await activityFixture<Record<string, unknown>[]>("sonarr", "manualimport")
    ).map((record) => planted(record, labelled) as Parameters<typeof mapCandidate>[1]);
    if (candidate === undefined) {
      throw new Error("The recorded scan holds no candidate");
    }

    const mapped = mapCandidate(
      { application: "sonarr", sourceKind: "tracked_download" },
      { ...candidate, rejections: [{ reason: `Refused with ${key}`, type: "permanent" }] },
      withhold,
    );

    expect(JSON.stringify(mapped)).not.toContain(key);
    expect(mapped?.decision.rejections[0]?.reason).toContain("[redacted key]");
  });
});
