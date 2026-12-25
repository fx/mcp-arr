import { beforeAll, describe, expect, it } from "vitest";
import { mapReleaseBase } from "../src/adapters/acquisition/parse.js";
import type { ReleaseSearchRequest } from "../src/adapters/acquisition/requests.js";
import { runReleaseSearch } from "../src/adapters/acquisition/service.js";
import { maxMessageLength, safeUpstreamText } from "../src/adapters/activity/parse.js";
import type { ActivityQueryRequest } from "../src/adapters/activity/requests.js";
import { type ActivityViewData, runActivityQuery } from "../src/adapters/activity/service.js";
import { contextRows, mapCandidate } from "../src/adapters/import/candidates.js";
import type { ApplicationId } from "../src/applications.js";
import { createUpstreamClient } from "../src/http/client.js";
import {
  carriesSecret,
  isWithheldMarker,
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

  it("decides on a reply just under the size cap as on a short one, and withholds a longer one unread", () => {
    const under = "ab "
      .repeat(maxCheckedTextLength)
      .slice(0, maxCheckedTextLength - key.length - 6);
    expect(carriesSecret(`${key} ${under}`, [key])).toBe(true);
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
    // deleted, and each whitespace run one space — read one character at a
    // time, as the sanitizer once did, so the bulk reading is held to it.
    const read = (value: string) => normalizeByCharacter(value).replaceAll(/\s+/gu, " ");
    // A text carries a key it holds as written, or as the sanitizer reads both,
    // where the key read that way still has something but whitespace in it.
    const carries = (text: string, readText: string, key: string, readKey: string) =>
      text.includes(key) || (readKey.trim() !== "" && readText.includes(readKey));
    const hidden = ["\u200b", "\ufeff", "\u061c", "\u00ad", "\u180e", "\u0000", "\u001b", "\u0085"];
    const spaces = [" ", "\t", "\n", "\r", "\u000b", "\u000c", "\u00a0", "\u2028", "\u3000"];
    const alphabet = ["a", "b", ...hidden, ...spaces];
    const keys = [
      "ab",
      "a b",
      "a  b",
      "a\tb",
      "a\u200bb",
      " ab",
      "ab ",
      "a b a",
      "\u00ad \u00ad",
      "\u200b\u200b",
    ];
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
        if (carriesSecret(text, set) !== carries(text, readText, key, readKey)) {
          disagreements.push(`${JSON.stringify(key)} in ${JSON.stringify(text)}`);
        }
      }
    }
    expect(disagreements.slice(0, 10)).toEqual([]);
    // Every text of up to four characters against every key: well under a
    // second alone, but a loaded runner can stretch it past the default.
  }, 20_000);

  it("normalizes every character exactly as a reading one character at a time does", () => {
    // Both readings decide each character alone, so agreeing on every code
    // point, lone surrogates included, is agreeing on every text.
    const differing: string[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      const character = String.fromCodePoint(code);
      if (normalizeHidden(character) !== normalizeByCharacter(character)) {
        differing.push(code.toString(16));
      }
    }
    expect(differing.slice(0, 10)).toEqual([]);
    const mixed = "a\u200b\tb\ufeff\u0000 \u0085c\r\n\u061cd\ud800e\u{e0001}";
    expect(normalizeHidden(mixed)).toBe(normalizeByCharacter(mixed));
    // Every code point is read: quick alone, but a loaded runner can stretch it past the default.
  }, 20_000);

  it("checks a message as long as the bound, hidden characters and all, in bounded time", () => {
    // A key-free message the sanitizer has to read: one hidden character in
    // it, or hidden characters throughout.
    const once = `${"refused here ".repeat(maxCheckedTextLength / 13)}\u200b`.slice(
      -maxCheckedTextLength,
    );
    const throughout = "a\u200b\t".repeat(maxCheckedTextLength / 3);
    const set = ["abcdefgh"];
    expect(carriesSecret(once, set)).toBe(false);
    expect(carriesSecret(throughout, set)).toBe(false);
    // A check against a rebuild of the same text one character at a time,
    // timed in turn and the fastest of several runs of each, so neither a
    // slow runner nor a paused worker decides it. Reading and matching
    // included, a check takes a fifth of a rebuild or less where one character
    // is hidden, even on a loaded machine; a check that rebuilt the text took
    // more than a whole one.
    const [checked, rebuilt] = fastest(
      () => carriesSecret(once, set),
      () => normalizeByCharacter(once),
    );
    expect(checked).toBeLessThan(0.6 * rebuilt);
  }, 60_000);

  it("reads a run of hidden and space characters once for a key that starts with one", () => {
    // A soft hyphen the sanitizer deletes, then a space: the key starts with
    // whitespace once read, so a long run of it, carrying no key, is the work.
    const set = ["\u00ad abc"];
    const text = `x${" \u200b".repeat(maxCheckedTextLength / 32 / 2 - 1)}y`;
    expect(carriesSecret(text, set)).toBe(false);
    // Against one rebuild of the run, timed in turn and the fastest of several
    // runs of each. A rescan of the run from each of its characters grows with
    // the square of its length, so even on a text a fraction of the bound it
    // takes many dozens of rebuilds, where reading it once takes about one or
    // less: the limit sits far from both, so a busy machine does not decide it.
    // The shorter text also lets a rescan fail here rather than hang.
    const [checked, rebuilt] = fastest(
      () => carriesSecret(text, set),
      () => normalizeByCharacter(text),
    );
    expect(checked).toBeLessThan(10 * rebuilt);
  }, 60_000);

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
    expect([withheldTextMarker, "[withheld]", "Example"].map(isWithheldMarker)).toEqual([
      true,
      true,
      false,
    ]);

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

  it("finds a key of characters the sanitizer deletes as it is written", () => {
    expect(carriesSecret("refused: a\u00ad\u00adb", ["\u00ad\u00ad"])).toBe(true);
    expect(carriesSecret("refused: a\u00adb", ["\u00ad\u00ad"])).toBe(false);
  });

  it("withholds a rejection quoting a key the sanitizer would read as only a space", () => {
    const softly = "\u00ad \u00ad";
    const mapped = mapReleaseBase(
      { guid: "example-guid", title: "Example", rejections: [`refused \u00ad \u00ad here`] },
      { detail: "summary", decided: true, withhold: (text) => carriesSecret(text, [softly]) },
    );
    expect(mapped.decision?.rejections[0]?.reason).toBe(withheldTextMarker);
    expect(carriesSecret("refused   here", [softly])).toBe(false);
  });

  it("looks for a key in linear time, however much of it the text repeats", () => {
    const set = [`${"a".repeat(128)}b`];
    const text = "a".repeat(maxCheckedTextLength);
    expect(carriesSecret(text, set)).toBe(false);
    // Against one rebuild of the text, timed in turn and the fastest of several
    // runs of each: a match retried from each character would take many times
    // as long, where one linear search takes about a quarter.
    const [checked, rebuilt] = fastest(
      () => carriesSecret(text, set),
      () => normalizeByCharacter(text),
    );
    expect(checked).toBeLessThan(rebuilt);
  }, 60_000);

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

  /**
   * The search's data, after asserting the key appears nowhere in what of it is
   * published: a release's cache identity and original title never are.
   */
  async function releasesOf(
    application: ApplicationId,
    request: ReleaseSearchRequest,
    routes: readonly string[],
    plant: (route: string, body: unknown) => unknown,
  ) {
    const harness = libraryHarness(application, await respondWith(application, routes, plant));
    const outcome = await runReleaseSearch(application, harness.client, request);
    if (outcome.status !== "ok") {
      throw new Error(`Expected an ok search, got ${outcome.error.code}`);
    }
    const published = {
      ...outcome,
      data: { ...outcome.data, items: outcome.data.items.map((item) => item.release) },
    };
    expect(JSON.stringify(published)).not.toContain(testApiKeys[application]);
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

  it("withholds a queue row's title", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "queue", detail: "full", paging: page },
      ["queue"],
      (_, body) => eachRecord(body, (record) => ({ ...record, title: `Release ${sonarrKey}` })),
    );
    for (const item of some(queueItems(data))) {
      expect(item.title).toBe(marker);
    }
  });

  it("withholds a history record's title and release group", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "history", detail: "full", paging: page },
      ["history"],
      (_, body) =>
        eachRecord(body, (record) => ({
          ...record,
          sourceTitle: `Release ${sonarrKey}`,
          data: {
            ...(record.data as Record<string, unknown>),
            releaseGroup: `Group ${sonarrKey}`,
          },
        })),
    );
    for (const record of some(historyRecords(data))) {
      expect(record.title).toBe(marker);
      expect(record.data?.releaseGroup).toBe(marker);
    }
  });

  it("withholds a blocklist record's title", async () => {
    const data = await activityOf(
      "sonarr",
      { view: "blocklist", detail: "full", paging: page },
      ["blocklist"],
      (_, body) =>
        eachRecord(body, (record) => ({ ...record, sourceTitle: `Release ${sonarrKey}` })),
    );
    for (const record of some(blocklistRecords(data))) {
      expect(record.title).toBe(marker);
    }
  });

  it("withholds a Prowlarr history record's title", async () => {
    const data = await activityOf(
      "prowlarr",
      { view: "history", detail: "full", paging: page },
      ["history"],
      (_, body) =>
        eachRecord(body, (record) => ({
          ...record,
          sourceTitle: `Release ${testApiKeys.prowlarr}`,
        })),
    );
    for (const record of some(historyRecords(data))) {
      expect(record.title).toBe(marker);
    }
  });

  it("publishes an ordinary title and release group exactly as they are written", async () => {
    const title = "Example Series (2021) S01E01 [WEBDL-1080p] - ExampleGroup";
    const releaseGroup = "Example-Group [v2]";
    const titled = (_: string, body: unknown) =>
      eachRecord(body, (record) => ({
        ...record,
        title,
        sourceTitle: title,
        data: { ...(record.data as Record<string, unknown>), releaseGroup },
      }));
    const read = (application: ApplicationId, view: "queue" | "history" | "blocklist") =>
      activityOf(application, { view, detail: "full", paging: page }, [view], titled);

    for (const item of some(queueItems(await read("sonarr", "queue")))) {
      expect(item.title).toBe(title);
    }
    for (const record of some(historyRecords(await read("sonarr", "history")))) {
      expect(record.title).toBe(title);
      expect(record.data?.releaseGroup).toBe(releaseGroup);
    }
    for (const record of some(blocklistRecords(await read("sonarr", "blocklist")))) {
      expect(record.title).toBe(title);
    }
    for (const record of some(historyRecords(await read("prowlarr", "history")))) {
      expect(record.title).toBe(title);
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

  /** One full search per application, the routes it reads, and the one its releases are on. */
  const searches: Readonly<
    Record<
      ApplicationId,
      { request: ReleaseSearchRequest; routes: readonly string[]; releases: string }
    >
  > = {
    sonarr: {
      request: { target: "sonarr_episode", detail: "full", episodeId: 42, paging: page },
      routes: ["release"],
      releases: "release",
    },
    radarr: {
      request: { target: "radarr_movie", detail: "full", movieId: 8, paging: page },
      routes: ["release"],
      releases: "release",
    },
    lidarr: {
      request: { target: "lidarr_album", detail: "full", albumId: 64, paging: page },
      routes: ["release", "indexerflag"],
      releases: "release",
    },
    prowlarr: {
      request: { target: "prowlarr_aggregate", detail: "full", term: "example", paging: page },
      routes: ["indexer", "indexerstatus", "search"],
      releases: "search",
    },
  };

  /**
   * The releases an application's search publishes, with `fields` written over
   * every one of them, and `flags` naming every indexer flag of Lidarr's.
   */
  async function releasesWith(
    application: ApplicationId,
    fields: Record<string, unknown>,
    flags?: string,
  ) {
    const { request, routes, releases } = searches[application];
    const data = await releasesOf(application, request, routes, (route, body) => {
      if (route === releases) {
        return eachRecord(body, (record) => ({ ...record, ...fields }));
      }
      return route === "indexerflag" && flags !== undefined
        ? eachRecord(body, (record) => ({ ...record, name: flags }))
        : body;
    });
    return some(data.items).map((item) => item.release);
  }

  for (const application of Object.keys(searches) as ApplicationId[]) {
    const configured = testApiKeys[application];
    /** Lidarr sets its flags as bits its own route names; the others name them. */
    const flagged = (name: string) =>
      application === "lidarr" ? { indexerFlags: 1 } : { indexerFlags: [name] };

    it(`withholds the title of a ${application} release`, async () => {
      for (const release of await releasesWith(application, { title: `Release ${configured}` })) {
        expect(release.title).toBe(marker);
      }
    });

    it(`withholds the release group and quality of a ${application} release`, async () => {
      const releases = await releasesWith(application, {
        releaseGroup: `Group ${configured}`,
        quality: { quality: { name: `Name ${configured}`, source: `Source ${configured}` } },
      });
      for (const release of releases) {
        expect(release.releaseGroup).toBe(marker);
        expect(release.quality).toMatchObject({ name: marker, source: marker });
      }
    });

    it(`withholds a language, custom format, and indexer flag of a ${application} release`, async () => {
      const flag = `Flag ${configured}`;
      const releases = await releasesWith(
        application,
        {
          languages: [{ name: "English" }, { name: `Language ${configured}` }],
          customFormats: [{ name: `Format ${configured}` }, { name: "Repack/Proper" }],
          ...flagged(flag),
        },
        flag,
      );
      for (const release of releases) {
        expect(release.languages).toEqual(["English", marker]);
        expect(release.detail?.customFormats).toEqual([marker, "Repack/Proper"]);
        expect(some(release.detail?.indexerFlags ?? []).every((name) => name === marker)).toBe(
          true,
        );
      }
    });

    it(`publishes the ordinary text of a ${application} release exactly as it is written`, async () => {
      for (const title of [
        "Artist-Album_Name-WEB-FLAC-2020-EXAMPLEGROUP",
        "Example/Zero (2021) S01E01 [WEBDL-1080p] - ExampleGroup",
        ` ${"Example Release ".repeat(20)}`,
      ]) {
        const releases = await releasesWith(
          application,
          {
            title,
            releaseGroup: "Example-Group [v2]",
            quality: { quality: { name: "WEBDL-1080p", source: "webdl" } },
            languages: [{ name: "English" }, { name: "Portuguese (Brazil)" }],
            customFormats: [{ name: "Repack/Proper" }, { name: "Example Format" }],
            ...flagged("Freeleech"),
          },
          "Freeleech",
        );
        for (const release of releases) {
          expect(release).toMatchObject({
            title,
            releaseGroup: "Example-Group [v2]",
            quality: { name: "WEBDL-1080p", source: "webdl" },
            languages: ["English", "Portuguese (Brazil)"],
            detail: { customFormats: ["Repack/Proper", "Example Format"] },
          });
          expect(some(release.detail?.indexerFlags ?? [])).toContain("Freeleech");
        }
      }
    });
  }

  it("withholds a Prowlarr release's category, and publishes an ordinary one as it is written", async () => {
    const releases = await releasesWith("prowlarr", {
      categories: [{ name: "TV/HD" }, { name: `TV/${testApiKeys.prowlarr}` }],
    });
    for (const release of releases) {
      expect(release.detail?.categories).toEqual(["TV/HD", marker]);
    }
  });

  it("withholds a Sonarr release's series title, and publishes an ordinary one as it is written", async () => {
    for (const [seriesTitle, published] of [
      [`Series ${sonarrKey}`, marker],
      ["Example/Zero", "Example/Zero"],
      ["Example_Series_With_One_Long_Unbroken_Name", "Example_Series_With_One_Long_Unbroken_Name"],
    ]) {
      for (const release of await releasesWith("sonarr", { seriesTitle })) {
        expect(release.application === "sonarr" && release.sonarr.seriesTitle).toBe(published);
      }
    }
  });

  it("withholds each of a Radarr release's movie titles on its own", async () => {
    const releases = await releasesWith("radarr", {
      movieTitles: ["Example/Zero", `Movie ${testApiKeys.radarr}`, " "],
      movieTitle: `Other ${testApiKeys.radarr}`,
    });
    for (const release of releases) {
      expect(release.application === "radarr" && release.radarr.movieTitles).toEqual([
        "Example/Zero",
        marker,
        marker,
      ]);
    }
  });

  it("keeps a withheld title and list member even where no marker can be published", () => {
    const mapped = mapReleaseBase(
      {
        guid: "example-guid",
        title: "Release configured credential",
        languages: [{ name: "Language withheld" }],
      },
      {
        detail: "summary",
        decided: true,
        withhold: (text) => carriesSecret(text, ["configured credential", "withheld"]),
      },
    );
    expect(mapped.title).toBe("");
    expect(mapped.languages).toEqual([""]);
  });
});

/**
 * The text of an import candidate, and of the context rows beside one: each
 * field planted with a short made-up key, and the mapping a candidate retains
 * for matching left as it was read.
 */
describe("the text of an import candidate", () => {
  const shortKey = "made-up-7";
  const withhold = (text: string) => carriesSecret(text, [shortKey]);
  const scan = { application: "sonarr", sourceKind: "tracked_download" } as const;
  type Row = Parameters<typeof mapCandidate>[1];

  /** The recorded clean candidate, with `fields` written over it, as mapped. */
  async function candidateWith(fields: Partial<Row>) {
    const [row] = await activityFixture<Row[]>("sonarr", "manualimport");
    const mapped = row && mapCandidate(scan, { ...row, ...fields }, withhold);
    if (mapped === undefined) {
      throw new Error("Expected the recorded candidate to map");
    }
    const { context, ...published } = mapped;
    expect(JSON.stringify(published)).not.toContain(shortKey);
    return { published, context };
  }

  /** Where a file name is read from, and what of it is published. */
  const names: readonly (readonly [string, Partial<Row>, string])[] = [
    [
      "a relative path whose name quotes a key",
      { relativePath: `Example ${shortKey}.mkv` },
      withheldTextMarker,
    ],
    [
      "a relative path whose folder quotes one",
      { relativePath: `${shortKey}/Example.mkv` },
      withheldTextMarker,
    ],
    [
      "a path whose folder quotes one",
      { relativePath: null, path: `/media/${shortKey}/Example.mkv` },
      withheldTextMarker,
    ],
    [
      "a name that quotes one, where its path gives none",
      { relativePath: null, path: "/media/example/", name: `Example ${shortKey}` },
      withheldTextMarker,
    ],
    [
      "an ordinary relative path",
      { relativePath: "Season 01/Example Series - S01E01 [WEBDL-1080p].mkv" },
      "Example Series - S01E01 [WEBDL-1080p].mkv",
    ],
  ];

  for (const [where, fields, published] of names) {
    it(`publishes the file name of a candidate and a context row read from ${where}`, async () => {
      expect((await candidateWith(fields)).published.fileName).toBe(published);

      const rows = contextRows(
        { application: "lidarr", sourceKind: "library_context" },
        [{ ...fields, additionalFile: true } as Row],
        withhold,
      );
      expect(rows.map((row) => row.fileName)).toEqual([published]);
    });
  }

  it("withholds a candidate's release group and type", async () => {
    const { published } = await candidateWith({
      releaseGroup: `Group ${shortKey}`,
      releaseType: `Type ${shortKey}`,
    });
    expect(published.releaseGroup).toBe(withheldTextMarker);
    expect(published.releaseType).toBe(withheldTextMarker);
  });

  it("withholds a candidate's quality name and source", async () => {
    const { published } = await candidateWith({
      quality: { quality: { name: `Name ${shortKey}`, source: `Source ${shortKey}` } },
    });
    expect(published.quality).toMatchObject({
      name: withheldTextMarker,
      source: withheldTextMarker,
    });
  });

  it("withholds a candidate's language, custom format, and indexer flag, each on its own", async () => {
    const { published } = await candidateWith({
      languages: [{ name: "English" }, { name: `Language ${shortKey}` }],
      customFormats: [{ name: "Repack/Proper" }, { name: `Format ${shortKey}` }],
      indexerFlags: ["Freeleech", `Flag ${shortKey}`],
    });
    expect(published.languages).toEqual(["English", withheldTextMarker]);
    expect(published.customFormats).toEqual(["Repack/Proper", withheldTextMarker]);
    expect(published.indexerFlags).toEqual(["Freeleech", withheldTextMarker]);
  });

  it("retains the quality, languages, and release group it was read with", async () => {
    const { context } = await candidateWith({
      quality: { quality: { name: `Name ${shortKey}` } },
      languages: [{ name: `Language ${shortKey}` }],
      releaseGroup: `Group ${shortKey}`,
    });
    expect(context.selected).toEqual({
      quality: `Name ${shortKey}`,
      languages: [`Language ${shortKey}`],
      releaseGroup: `Group ${shortKey}`,
    });
  });

  it("publishes a candidate's ordinary text exactly as it is written", async () => {
    const { published, context } = await candidateWith({
      relativePath: "Example Series - S01E01 (2021) [Bluray-1080p].mkv",
      releaseGroup: "Example-Group [v2]",
      releaseType: "singleEpisode",
      quality: { quality: { name: "Bluray-1080p", source: "bluray" } },
      languages: [{ name: "Portuguese (Brazil)" }],
      customFormats: [{ name: "Repack/Proper" }],
      indexerFlags: ["Freeleech"],
    });
    expect(published).toMatchObject({
      fileName: "Example Series - S01E01 (2021) [Bluray-1080p].mkv",
      releaseGroup: "Example-Group [v2]",
      releaseType: "singleEpisode",
      quality: { name: "Bluray-1080p", source: "bluray" },
      languages: ["Portuguese (Brazil)"],
      customFormats: ["Repack/Proper"],
      indexerFlags: ["Freeleech"],
    });
    expect(context.selected).toEqual({
      quality: "Bluray-1080p",
      languages: ["Portuguese (Brazil)"],
      releaseGroup: "Example-Group [v2]",
    });
  });
});

/** The sanitizer's reading as it once was, one character at a time: the oracle {@link normalizeHidden} is held to. */
function normalizeByCharacter(value: string): string {
  let normalized = "";
  for (const character of value) {
    if (formatCharacter.test(character)) {
      continue;
    }
    if (controlCharacter.test(character)) {
      normalized += whitespaceCharacter.test(character) ? " " : "";
      continue;
    }
    normalized += character;
  }
  return normalized;
}

const formatCharacter = /\p{Cf}/u;
const controlCharacter = /\p{Cc}/u;
const whitespaceCharacter = /\s/u;

/**
 * The fastest of several timed runs of `work` and of `baseline`, taking turns
 * after one untimed run each: a paused or busy worker can only lengthen a run,
 * so the fastest is the one nearest the work itself, and taking turns lets
 * both sides of the comparison see the same machine. Many runs of a long text
 * can pass the default timeout on a loaded runner, so callers set a longer one:
 * the comparison, not the timeout, is the check.
 */
function fastest(work: () => unknown, baseline: () => unknown): readonly [number, number] {
  const timed = (run: () => unknown) => {
    const start = performance.now();
    run();
    return performance.now() - start;
  };
  work();
  baseline();
  let best: [number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let run = 0; run < 7; run += 1) {
    best = [Math.min(best[0], timed(work)), Math.min(best[1], timed(baseline))];
  }
  return best;
}
