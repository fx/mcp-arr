import { beforeAll, describe, expect, it } from "vitest";
import { mapReleaseBase } from "../src/adapters/acquisition/parse.js";
import { maxMessageLength, safeUpstreamText } from "../src/adapters/activity/parse.js";
import { contextRows, fileNameOf, mapCandidate } from "../src/adapters/import/candidates.js";
import { carriesSecret, withheldTextMarker } from "../src/http/secrets.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolResult } from "../src/tools/results.js";
import { activityFixture } from "./support/activity.js";
import {
  allApplicationsEnvironment,
  createTestToolContext,
  jsonResponse,
  testApiKeys,
} from "./support/tool-context.js";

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
      expect(published, view).toContain(withheldTextMarker);
    });
  }

  for (const view of ["queue", "history", "blocklist", "health", "commands", "disk_space"]) {
    it(`withholds a configured key from the labels of the ${view} view`, async () => {
      const result = await activity(view, labels);

      expect(result.applications[0]?.status, view).toBe("ok");
      const published = JSON.stringify(result);
      expect(published, view).not.toContain(key);
      expect(published, view).toContain(withheldTextMarker);
    });
  }
});

describe("the release and import labels", () => {
  const withhold = (text: string) => carriesSecret(text, [key]);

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
    expect(mapped.decision?.rejections[0]?.reason).toBe(withheldTextMarker);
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
    expect(mapped?.decision.rejections[0]?.reason).toBe(withheldTextMarker);
  });
});

describe("withholding a configured key around a sanitizer", () => {
  const withholding =
    (...keys: string[]) =>
    (text: string) =>
      carriesSecret(text, keys);

  it("leaves no prefix of a key split by a hidden character near the length bound", () => {
    // A zero-width space the sanitizer deletes, inside a key the length bound
    // would otherwise cut once the key is whole again.
    const split = `${key.slice(0, 5)}\u200b${key.slice(5)}`;
    for (let offset = 0; offset < key.length; offset += 1) {
      // Ordinary words, which no sanitizer rule redacts, up to the bound.
      const filler = "ab ".repeat(maxMessageLength).slice(0, maxMessageLength - offset);
      const value = `${filler}${split}`;
      const published = safeUpstreamText(value, withholding(key)) ?? "";
      expect(published, String(offset)).not.toContain(key.slice(0, 3));
    }
  });

  it("takes a key carrying a path separator out of the whole path before naming a file", () => {
    const separated = "abcdefgh/ijklmnop";
    const name = fileNameOf(`/downloads/example/${separated}`, [], withholding(separated));
    expect(name ?? "").not.toContain("ijklmnop");
    expect(name ?? "").not.toContain("abcdefgh");
  });

  it("takes a key carrying a path separator out of a volume's path before naming it", async () => {
    const separated = "abcdefgh/ijklmnop";
    const context = createTestToolContext({
      environment: { ...allApplicationsEnvironment, RADARR_API_KEY: separated },
      fetch: async (url) =>
        url.includes("system/status")
          ? jsonResponse(texts.get("system/status"))
          : jsonResponse([{ path: `/mnt/${separated}`, freeSpace: 1, totalSpace: 2 }]),
    });
    const parsed = activityTool.inputSchema.safeParse({
      view: "disk_space",
      applications: ["sonarr"],
    });
    if (!parsed.success) {
      throw new Error(`Arguments rejected: ${parsed.error.message}`);
    }

    const result = await activityTool.handle(context, parsed.data);

    expect(result.applications[0]?.status).toBe("ok");
    expect(JSON.stringify(result)).not.toContain("ijklmnop");
    expect(JSON.stringify(result)).not.toContain("abcdefgh");
  });

  it("withholds a key with consecutive spaces whole, as the sanitizer would collapse it", () => {
    const spaced = "abc  def";
    expect(safeUpstreamText(`refused: ${spaced} was wrong`, withholding(spaced))).toBe(
      withheldTextMarker,
    );
    expect(safeUpstreamText(`refused: abc def was wrong`, withholding(spaced))).toBe(
      withheldTextMarker,
    );
  });

  it("leaves no prefix of a key carrying a tab near the length bound", () => {
    const tabbed = "radarr\tsecret-key-of-length";
    for (let offset = 0; offset < tabbed.length; offset += 1) {
      const filler = "ab ".repeat(maxMessageLength).slice(0, maxMessageLength - offset);
      const published = safeUpstreamText(`${filler}${tabbed}`, withholding(tabbed)) ?? "";
      expect(published, String(offset)).not.toContain("rad");
    }
  });

  it("takes a key carrying a tab and a separator out of the whole path before naming a file", () => {
    const tabbed = "abc\tdefgh/ijklmnop";
    const name = fileNameOf(`/downloads/example/${tabbed}`, [], withholding(tabbed));
    expect(name ?? "").not.toContain("ijklmnop");
    expect(name ?? "").not.toContain("defgh");
  });

  it("publishes key-free text exactly as the sanitizer does, whatever its markers spell", () => {
    // Keys that the sanitizer's own markers happen to contain.
    for (const short of ["url", "key", "redacted"]) {
      for (const value of [
        "see https://example.invalid/a for details",
        "path /media/example/file.mkv",
        "plain words only",
      ]) {
        expect(safeUpstreamText(value, withholding(short)), `${short}: ${value}`).toBe(
          safeUpstreamText(value, () => false),
        );
      }
    }
  });

  it("withholds text carrying two overlapping keys whole, leaving neither in part", () => {
    const published = safeUpstreamText(
      "refused abcdefghijklmnop today",
      withholding("abcdefgh", "hijklmnop"),
    );
    expect(published).toBe(withheldTextMarker);
  });

  it("withholds a file name whose path carries a key across its last separator", () => {
    const name = fileNameOf("/downloads/secretfoldername/file.mkv", [], withholding("name/file"));
    expect(name).toBe(withheldTextMarker);
  });

  it("withholds a credential pair whose name is a configured key, value and all", () => {
    const published = safeUpstreamText("login failed: password=hunter2", withholding("password"));
    expect(published).toBe(withheldTextMarker);
  });

  it("withholds a rejection quoting a release's GUID that carries a key", () => {
    const mapped = mapReleaseBase(
      {
        guid: "opaque:abcdefgh:identity",
        title: "Example",
        rejections: ["release opaque:abcdefgh:identity was refused"],
      },
      { detail: "summary", decided: true, withhold: withholding("abcdefgh") },
    );
    expect(mapped.decision?.rejections[0]?.reason).toBe(withheldTextMarker);
    expect(JSON.stringify(mapped)).not.toContain("identity");
  });

  it("withholds a file name whose long identifier carries a key", () => {
    const half = "A1b2C3d4E5f6G7h8I9j0";
    const name = fileNameOf(
      `/downloads/example/${half}abcdefgh${half}.mkv`,
      [],
      withholding("abcdefgh"),
    );
    expect(name).toBe(withheldTextMarker);
  });

  it("withholds a scanned row's name from its full path, falling back to no other label", () => {
    const row = {
      path: "/downloads/abcdefgh/ijklmnop",
      relativePath: "ijklmnop",
      name: "ijklmnop",
      rejections: [],
    };
    const context = { application: "sonarr", sourceKind: "tracked_download" } as const;
    const withhold = withholding("abcdefgh/ijklmnop");

    expect(mapCandidate(context, row, withhold)?.fileName).toBe(withheldTextMarker);
    expect(contextRows(context, [{ ...row, additionalFile: true }], withhold)[0]?.fileName).toBe(
      withheldTextMarker,
    );
  });

  it("keeps a rejection quoting a short key, so a release with no approval flags is refused", () => {
    const mapped = mapReleaseBase(
      { guid: "example-guid", title: "Example", rejections: ["Refused by abc"] },
      { detail: "summary", decided: true, withhold: withholding("abc") },
    );
    expect(mapped.decision?.approved).toBe(false);
    expect(mapped.decision?.rejections).toEqual([
      { type: expect.any(String), reason: withheldTextMarker },
    ]);
  });
});
