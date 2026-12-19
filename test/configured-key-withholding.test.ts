import { beforeAll, describe, expect, it } from "vitest";
import { mapReleaseBase } from "../src/adapters/acquisition/parse.js";
import type { ReleaseSearchRequest } from "../src/adapters/acquisition/requests.js";
import { runReleaseSearch } from "../src/adapters/acquisition/service.js";
import { maxMessageLength, safeUpstreamText } from "../src/adapters/activity/parse.js";
import type { ActivityQueryRequest } from "../src/adapters/activity/requests.js";
import { type ActivityViewData, runActivityQuery } from "../src/adapters/activity/service.js";
import { mapCandidate } from "../src/adapters/import/candidates.js";
import type { ApplicationId } from "../src/applications.js";
import { createUpstreamClient } from "../src/http/client.js";
import {
  carriesSecret,
  maxCheckedTextLength,
  normalizeHidden,
  publishableText,
  withheldTextMarker,
} from "../src/http/secrets.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolResult } from "../src/tools/results.js";
import {
  activityFixture,
  blocklistRecords,
  commandActivity,
  diskConditions,
  expectOk as expectActivityOk,
  healthChecks,
  historyRecords,
  indexerStatistics,
  queueItems,
} from "./support/activity.js";
import { libraryHarness } from "./support/library.js";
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
    // A capital sharp s lowercases to a sharp s on its own, though it
    // uppercases no further, and the whole string's casings disagree with it.
    expect(carriesSecret("\u1e9e\u03bf\u03c3\u03b1", ["\u00df\u039f\u03a3"])).toBe(true);
  });

  it("decides on a reply just under the size cap as on a short one, and withholds a longer one unread", () => {
    const under = "ab "
      .repeat(maxCheckedTextLength)
      .slice(0, maxCheckedTextLength - key.length - 6);
    expect(carriesSecret(`${key} ${under}`, [key])).toBe(true);
    expect(carriesSecret(`${under}${key.toUpperCase()}`, [key])).toBe(true);
    // Found though a zero-width space the sanitizer deletes splits it.
    expect(carriesSecret(`${under}${key.slice(0, 5)}\u200b${key.slice(5)}`, [key])).toBe(true);
    expect(carriesSecret(under, [key, "abc  def"])).toBe(false);
    expect(safeUpstreamText(under, withholding(key))).toBe(safeUpstreamText(under, () => false));

    const over = "ab ".repeat(maxCheckedTextLength).slice(0, maxCheckedTextLength + 1);
    expect(carriesSecret(over, [key])).toBe(true);
    expect(safeUpstreamText(over, withholding(key))).toBe(withheldTextMarker);
  });

  it("finds a key whose whitespace follows a character the sanitizer deletes", () => {
    expect(carriesSecret("refused: ab\u200b cd", ["ab cd"])).toBe(true);
  });

  it("does not take a byte order mark the sanitizer deletes for the space a key holds", () => {
    expect(carriesSecret("refused: a\ufeffb", ["a b"])).toBe(false);
  });

  it("agrees with the text as the sanitizer reads it, around every hidden and space character", () => {
    // The text as the upstream-text sanitizer reads it: what it deletes
    // deleted, and each whitespace run one space.
    const read = (value: string) => normalizeHidden(value).replaceAll(/\s+/gu, " ");
    const hidden = ["\u200b", "\ufeff", "\u061c", "\u00ad", "\u180e", "\u0000", "\u001b", "\u0085"];
    const spaces = [" ", "\t", "\n", "\r", "\u000b", "\u000c", "\u00a0", "\u2028", "\u3000"];
    const alphabet = ["a", "b", ...hidden, ...spaces];
    const keys = ["ab", "a b", "a  b", "a\tb", "a\u200bb", " ab", "ab ", "a b a"];
    const texts: string[] = [""];
    for (let length = 1; length <= 4; length += 1) {
      for (const text of texts.filter((value) => [...value].length === length - 1)) {
        for (const character of alphabet) {
          texts.push(text + character);
        }
      }
    }
    // Each text and key is read once, and each key set is one array held
    // across the loop, so its patterns are compiled once.
    const readTexts = texts.map((text) => [text, read(text)] as const);
    const disagreements: string[] = [];
    for (const key of keys) {
      const set = [key];
      const readKey = read(key);
      for (const [text, readText] of readTexts) {
        if (carriesSecret(text, set) !== readText.includes(readKey)) {
          disagreements.push(`${JSON.stringify(key)} in ${JSON.stringify(text)}`);
        }
      }
    }
    expect(disagreements.slice(0, 10)).toEqual([]);
  });

  it("reads a run of hidden and space characters once for a key that starts with one", () => {
    // A soft hyphen the sanitizer deletes, then a space: the key starts with
    // whitespace once read, so a long run of it, carrying no key, is the work.
    const set = ["\u00ad abc"];
    const timed = (length: number) => {
      const text = `x${" \u200b".repeat(length / 2)}y`;
      const start = performance.now();
      expect(carriesSecret(text, set)).toBe(false);
      return performance.now() - start;
    };
    timed(1_000);
    const short = Math.max(timed(8_000), 0.5);
    const long = timed(16_000);
    // Doubling the run about doubles the time; a rescan of the run from each
    // of its characters would quadruple it.
    expect(long).toBeLessThan(short * 3.5 + 20);
  });

  it("finds a key's double s as a sharp s and a sharp s as a double s", () => {
    expect(carriesSecret("refused: STRASSE-KEY", ["stra\u00dfe-key"])).toBe(true);
    expect(carriesSecret("refused: stra\u00dfe-key", ["STRASSE-KEY"])).toBe(true);
    expect(carriesSecret("refused: STRA\u1e9eE-KEY", ["strasse-key"])).toBe(true);
    expect(carriesSecret("refused: strase-key", ["STRASSE-KEY"])).toBe(false);
  });

  it("publishes a marker that carries no configured key, down to an empty one", () => {
    const sanitize = (text: string) => text;
    const withheld = (keys: string[]) =>
      publishableText(
        "refused: configured credential here",
        (text) => carriesSecret(text, keys),
        sanitize,
      );
    expect(withheld(["configured credential"])).toBe("[withheld]");
    expect(withheld(["configured credential", "withheld"])).toBe("");

    // A rejection whose reason is withheld keeps its type, though nothing is left to read.
    const mapped = mapReleaseBase(
      {
        guid: "example-guid",
        title: "Example",
        rejections: [{ reason: "withheld for configured credential", type: "permanent" }],
      },
      {
        detail: "summary",
        decided: true,
        withhold: (text) => carriesSecret(text, ["configured credential", "withheld"]),
      },
    );
    expect(mapped.decision?.rejections).toEqual([{ type: "permanent", reason: "" }]);
  });

  it("finds a key whose full casing changes its length", () => {
    for (const text of ["refused: STRASSE", "refused: strasse", "refused: Stra\u00dfe"]) {
      expect(carriesSecret(text, ["stra\u00dfe"]), text).toBe(true);
    }
    expect(carriesSecret("refused: strase", ["stra\u00dfe"])).toBe(false);
  });

  it("finds a key of characters the sanitizer deletes as it is written", () => {
    expect(carriesSecret("refused: a\u00ad\u00adb", ["\u00ad\u00ad"])).toBe(true);
    expect(carriesSecret("refused: a\u00adb", ["\u00ad\u00ad"])).toBe(false);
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

/**
 * The labels an instance writes that are shown and nothing else: never
 * matched, translated, or sent back upstream. Each one is planted with the
 * application's own configured key — a short one no credential shape would
 * catch — and every field it was planted in must come back as the marker, on a
 * record that was mapped, while the key appears nowhere in the answer.
 */
describe("display-only labels", () => {
  /** Answers each route with its recorded body, changed by `plant`. */
  async function respondWith(
    application: ApplicationId,
    routes: readonly string[],
    plant: (route: string, body: unknown) => unknown,
  ) {
    const bodies = new Map<string, unknown>();
    for (const route of routes) {
      bodies.set(route, plant(route, await activityFixture(application, route)));
    }
    return (call: { url: URL }) => {
      const route = call.url.pathname.replace(/^\/api\/v\d\//u, "");
      const body = bodies.get(route);
      return body === undefined ? jsonResponse({ message: "not found" }, 404) : jsonResponse(body);
    };
  }

  /** Every record of a paged or bare-array body, changed by `change`. */
  function eachRecord(body: unknown, change: (record: Record<string, unknown>) => unknown) {
    if (Array.isArray(body)) {
      return body.map((record) => change(record as Record<string, unknown>));
    }
    const paged = body as { records: Record<string, unknown>[] };
    return { ...paged, records: paged.records.map(change) };
  }

  /** The view's data, after asserting the key appears nowhere in the answer. */
  async function activityOf(
    application: ApplicationId,
    request: ActivityQueryRequest,
    routes: readonly string[],
    plant: (route: string, body: unknown) => unknown,
  ): Promise<ActivityViewData> {
    const harness = libraryHarness(application, await respondWith(application, routes, plant));
    const outcome = await runActivityQuery(application, harness.client, request);
    expect(JSON.stringify(outcome)).not.toContain(testApiKeys[application]);
    return expectActivityOk(outcome).data;
  }

  /** The search's data, after asserting the key appears nowhere in the answer. */
  async function releasesOf(
    application: ApplicationId,
    request: ReleaseSearchRequest,
    routes: readonly string[],
    plant: (route: string, body: unknown) => unknown,
  ) {
    const harness = libraryHarness(application, await respondWith(application, routes, plant));
    const outcome = await runReleaseSearch(application, harness.client, request);
    expect(JSON.stringify(outcome)).not.toContain(testApiKeys[application]);
    if (outcome.status !== "ok") {
      throw new Error(`Expected an ok search, got ${outcome.error.code}`);
    }
    expect(outcome.data.items.length).toBeGreaterThan(0);
    return outcome.data;
  }

  /** The mapped records, after asserting there is at least one. */
  function some<TRecord>(records: readonly TRecord[]): readonly TRecord[] {
    expect(records.length).toBeGreaterThan(0);
    return records;
  }

  const page = { pageSize: 25 };
  const sonarrKey = testApiKeys.sonarr;
  const marker = withheldTextMarker;

  it("withholds a queue row's status title, indexer, and download client", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "queue", detail: "full", paging: page },
      ["queue"],
      (_, body) =>
        eachRecord(body, (record) => ({
          ...record,
          statusMessages: [{ title: `Import failed ${sonarrKey}`, messages: [] }],
          indexer: `Indexer ${sonarrKey}`,
          downloadClient: `Client ${sonarrKey}`,
        })),
    );
    for (const item of some(queueItems(data))) {
      expect(item.evidence.statusMessages[0]?.title).toBe(marker);
      expect(item.origin?.indexer).toBe(marker);
      expect(item.origin?.downloadClient).toBe(marker);
    }
  });

  it("withholds a history record's reason, indexer, and download client", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "history", detail: "full", paging: page },
      ["history"],
      (_, body) =>
        eachRecord(body, (record) => ({
          ...record,
          data: {
            ...(record.data as Record<string, unknown>),
            reason: `Refused with ${sonarrKey}`,
            indexer: `Indexer ${sonarrKey}`,
            downloadClient: `Client ${sonarrKey}`,
          },
        })),
    );
    for (const record of some(historyRecords(data))) {
      expect(record.data?.reason).toBe(marker);
      expect(record.data?.indexer).toBe(marker);
      expect(record.data?.downloadClient).toBe(marker);
    }
  });

  it("withholds a blocklist record's indexer", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "blocklist", detail: "full", paging: page },
      ["blocklist"],
      (_, body) => eachRecord(body, (record) => ({ ...record, indexer: `Indexer ${sonarrKey}` })),
    );
    for (const record of some(blocklistRecords(data))) {
      expect(record.indexer).toBe(marker);
    }
  });

  it("withholds a health check's source", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "health", detail: "full", paging: page },
      ["health"],
      (_, body) => eachRecord(body, (record) => ({ ...record, source: `Source ${sonarrKey}` })),
    );
    for (const check of some(healthChecks(data))) {
      expect(check.source).toBe(marker);
    }
  });

  it("withholds a command's trigger", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "commands", detail: "full", paging: page },
      ["command"],
      (_, body) => eachRecord(body, (record) => ({ ...record, trigger: `by ${sonarrKey}` })),
    );
    for (const command of some(commandActivity(data))) {
      expect(command.trigger).toBe(marker);
    }
  });

  it("withholds a volume's label when its label or its path carries a key, falling back to neither", async () => {
    for (const volume of [
      { path: "/media/example", label: `Media ${sonarrKey}` },
      { path: `/media/${sonarrKey}`, label: "Media" },
      { path: `/media/${sonarrKey}`, label: "" },
    ]) {
      const data = await activityOf(
        "sonarr",
        { view: "disk_space", detail: "full", paging: page },
        ["diskspace"],
        () => [{ ...volume, freeSpace: 1, totalSpace: 2 }],
      );
      expect(some(diskConditions(data))[0]?.label, volume.path).toBe(marker);
    }
  });

  it("withholds a Prowlarr indexer's name in its statistics and a query's type in its history", async () => {
    const prowlarrKey = testApiKeys.prowlarr;
    const statistics = await activityOf(
      "prowlarr",
      { view: "indexer_statistics", detail: "full", paging: page },
      ["indexerstats"],
      (_, body) => {
        const stats = body as { indexers: Record<string, unknown>[] };
        return {
          ...stats,
          indexers: stats.indexers.map((indexer) => ({
            ...indexer,
            indexerName: `Indexer ${prowlarrKey}`,
          })),
        };
      },
    );
    for (const statistic of some(indexerStatistics(statistics))) {
      expect(statistic.indexer.name).toBe(marker);
    }

    const history = await activityOf(
      "prowlarr",
      { view: "history", detail: "full", paging: page },
      ["history"],
      (_, body) =>
        eachRecord(body, (record) => ({
          ...record,
          data: { ...(record.data as Record<string, unknown>), queryType: `q ${prowlarrKey}` },
        })),
    );
    for (const record of some(historyRecords(history))) {
      expect(record.data?.queryType).toBe(marker);
    }
  });

  it("withholds a release's indexer name", async () => {
    const data = await releasesOf(
      "sonarr",
      { target: "sonarr_episode", detail: "full", episodeId: 42, paging: page },
      ["release"],
      (_, body) => eachRecord(body, (record) => ({ ...record, indexer: `Indexer ${sonarrKey}` })),
    );
    for (const item of data.items) {
      expect(item.release.indexer.name).toBe(marker);
    }
  });

  it("withholds a Radarr release's edition", async () => {
    const radarrKey = testApiKeys.radarr;
    const data = await releasesOf(
      "radarr",
      { target: "radarr_movie", detail: "full", movieId: 8, paging: page },
      ["release"],
      (_, body) => eachRecord(body, (record) => ({ ...record, edition: `Cut ${radarrKey}` })),
    );
    for (const item of data.items) {
      expect(item.release.application === "radarr" && item.release.radarr.edition).toBe(marker);
    }
  });

  it("withholds a Lidarr release's parsed artist and album", async () => {
    const lidarrKey = testApiKeys.lidarr;
    const data = await releasesOf(
      "lidarr",
      { target: "lidarr_album", detail: "full", albumId: 64, paging: page },
      ["release", "indexerflag"],
      (route, body) =>
        route === "release"
          ? eachRecord(body, (record) => ({
              ...record,
              artistName: `Artist ${lidarrKey}`,
              albumTitle: `Album ${lidarrKey}`,
            }))
          : body,
    );
    for (const item of data.items) {
      const lidarr = item.release.application === "lidarr" ? item.release.lidarr : undefined;
      expect(lidarr?.artistName).toBe(marker);
      expect(lidarr?.albumTitle).toBe(marker);
    }
  });

  it("withholds the indexer names of a Prowlarr search, on its releases and its outcomes", async () => {
    const prowlarrKey = testApiKeys.prowlarr;
    const data = await releasesOf(
      "prowlarr",
      { target: "prowlarr_aggregate", detail: "full", term: "example", paging: page },
      ["indexer", "indexerstatus", "search"],
      (route, body) =>
        route === "indexerstatus"
          ? body
          : eachRecord(body, (record) => ({
              ...record,
              ...(route === "indexer" ? { name: `Indexer ${prowlarrKey}` } : {}),
              ...(route === "search" ? { indexer: `Indexer ${prowlarrKey}` } : {}),
            })),
    );
    for (const item of data.items) {
      expect(item.release.indexer.name).toBe(marker);
    }
    for (const outcome of some(data.completeness?.indexers ?? [])) {
      expect(outcome.indexer.name).toBe(marker);
    }
  });
});
