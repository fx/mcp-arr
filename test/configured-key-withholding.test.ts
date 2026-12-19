import { beforeAll, describe, expect, it } from "vitest";
import { mapReleaseBase } from "../src/adapters/acquisition/parse.js";
import { maxMessageLength, safeUpstreamText } from "../src/adapters/activity/parse.js";
import { mapCandidate } from "../src/adapters/import/candidates.js";
import { createUpstreamClient } from "../src/http/client.js";
import { carriesSecret, withheldTextMarker } from "../src/http/secrets.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolResult } from "../src/tools/results.js";
import { activityFixture } from "./support/activity.js";
import { createTestToolContext, jsonResponse, testApiKeys } from "./support/tool-context.js";

/**
 * Configured API keys kept out of the free-text messages an instance writes.
 *
 * Each key here is shorter than the generic 32-character shape, so no
 * credential pattern would catch it: only the exact configured value can. One
 * application's key is planted in another's answers, because an instance can
 * quote any of them.
 */

const activityTool = findToolDefinition("arr_activity_query") as ToolDefinition;

/** Radarr's key, written into Sonarr's answers. */
const key = testApiKeys.radarr;

/** The fields an instance writes its messages in. */
const messageFields = new Set(["message", "messages", "errorMessage"]);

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

const routes = ["queue", "history", "blocklist", "health", "command"] as const;
const messages = new Map<string, unknown>();

beforeAll(async () => {
  messages.set("system/status", await activityFixture("sonarr", "system/status"));
  for (const route of routes) {
    messages.set(route, planted(await activityFixture("sonarr", route), messageFields));
  }
});

async function activity(view: string): Promise<ToolResult<unknown>> {
  const context = createTestToolContext({
    fetch: async (url) => {
      const route = new URL(url).pathname.replace(/^.*\/api\/v3\//u, "");
      const body = messages.get(route);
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
    it(`withholds a message of the ${view} view that quotes a configured key`, async () => {
      const result = await activity(view);

      expect(result.applications[0]?.status, view).toBe("ok");
      const published = JSON.stringify(result);
      expect(published, view).not.toContain(key);
      expect(published, view).toContain(withheldTextMarker);
    });
  }
});

describe("the release and import rejections", () => {
  const withhold = (text: string) => carriesSecret(text, [key]);

  it("withholds a release's rejection that quotes a configured key", async () => {
    const [release] = await activityFixture<Parameters<typeof mapReleaseBase>[0][]>(
      "sonarr",
      "release",
    );
    if (release === undefined) {
      throw new Error("The recorded release search holds no release");
    }

    const mapped = mapReleaseBase(
      { ...release, rejections: [`Refused with ${key}`] },
      { detail: "full", decided: true, withhold },
    );

    expect(JSON.stringify(mapped)).not.toContain(key);
    expect(mapped.decision?.rejections[0]?.reason).toBe(withheldTextMarker);
  });

  it("withholds an import candidate's rejection that quotes a configured key", async () => {
    const [candidate] = await activityFixture<Parameters<typeof mapCandidate>[1][]>(
      "sonarr",
      "manualimport",
    );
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

  it("withholds a rejection quoting a release's GUID that carries a key", () => {
    const mapped = mapReleaseBase(
      {
        guid: "opaque:abcdefgh:identity",
        title: "Example",
        rejections: ["release opaque:abcdefgh:identity was refused"],
      },
      { detail: "summary", decided: true, withhold: (text) => carriesSecret(text, ["abcdefgh"]) },
    );
    expect(mapped.decision?.rejections[0]?.reason).toBe(withheldTextMarker);
    expect(JSON.stringify(mapped)).not.toContain("identity");
  });

  it("keeps a rejection quoting a short key, so a release with no approval flags is refused", () => {
    const mapped = mapReleaseBase(
      { guid: "example-guid", title: "Example", rejections: ["Refused by abc"] },
      { detail: "summary", decided: true, withhold: (text) => carriesSecret(text, ["abc"]) },
    );
    expect(mapped.decision?.approved).toBe(false);
    expect(mapped.decision?.rejections).toEqual([
      { type: expect.any(String), reason: withheldTextMarker },
    ]);
  });
});

describe("withholding a message that carries a configured key", () => {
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
      const published = safeUpstreamText(`${filler}${split}`, withholding(key)) ?? "";
      expect(published, String(offset)).not.toContain(key.slice(0, 3));
    }
  });

  it("withholds a key with consecutive spaces whole, as the sanitizer would collapse it", () => {
    const spaced = "abc  def";
    for (const value of [`refused: ${spaced} was wrong`, "refused: abc def was wrong"]) {
      expect(safeUpstreamText(value, withholding(spaced))).toBe(withheldTextMarker);
    }
  });

  it("leaves no prefix of a key carrying a tab near the length bound", () => {
    const tabbed = "radarr\tsecret-key-of-length";
    for (let offset = 0; offset < tabbed.length; offset += 1) {
      const filler = "ab ".repeat(maxMessageLength).slice(0, maxMessageLength - offset);
      const published = safeUpstreamText(`${filler}${tabbed}`, withholding(tabbed)) ?? "";
      expect(published, String(offset)).not.toContain("rad");
    }
  });

  it("withholds text carrying two overlapping keys whole, leaving neither in part", () => {
    const published = safeUpstreamText(
      "refused abcdefghijklmnop today",
      withholding("abcdefgh", "hijklmnop"),
    );
    expect(published).toBe(withheldTextMarker);
  });

  it("withholds a credential pair whose name is a configured key, value and all", () => {
    const published = safeUpstreamText("login failed: password=hunter2", withholding("password"));
    expect(published).toBe(withheldTextMarker);
  });

  it("finds a key whatever casing the text holds it in, Greek sigma included", () => {
    // Capital omicron and sigma lowercase to a final sigma on their own and to
    // a medial one inside a longer word, so no one lowercasing of both strings
    // finds the key, though it is there as written.
    expect(carriesSecret("\u039f\u03a3\u0391", ["\u039f\u03a3"])).toBe(true);
    expect(carriesSecret("refused: \u03bf\u03c3\u03b1", ["\u039f\u03a3"])).toBe(true);
    expect(carriesSecret("refused: RADARR-SECRET-KEY", [key])).toBe(true);
    expect(carriesSecret("refused: nothing", ["\u039f\u03a3"])).toBe(false);
  });

  it("always withholds the client's own key, with no other key configured", () => {
    const client = createUpstreamClient({
      application: "sonarr",
      baseUrl: "https://sonarr.example.invalid",
      apiBasePath: "/api/v3",
      apiKey: testApiKeys.sonarr,
    });
    expect(client.carriesConfiguredKey(`failed with ${testApiKeys.sonarr}`)).toBe(true);
    expect(client.carriesConfiguredKey("failed with nothing")).toBe(false);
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
});
