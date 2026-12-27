import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EnvironmentRecord, MediaDefaults } from "../src/config/environment.js";
import type { FetchLike } from "../src/http/client.js";
import { systemClock } from "../src/state/clock.js";
import { createDownloadClaims } from "../src/state/download-claims.js";
import { createTitleLocks } from "../src/state/title-locks.js";
import type { AddResult } from "../src/tools/media/schemas.js";
import { fixturePathFor, loadFixture } from "./support/fixtures.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { callMediaTool, createMediaContext, createMediaInstances } from "./support/media.js";
import { allApplicationsEnvironment, fixtureRoot, jsonResponse } from "./support/tool-context.js";

/**
 * `media_add` after a create whose outcome is unknown and whose title the
 * library does not show, for every kind of title and for an album both of a new
 * artist and of one in the library.
 */

type Row = Record<string, unknown>;

const newAlbum = "00000000-0000-4000-8000-000000000004";
const heldArtistId = 17;

const movies = "the source of movies";
const series = "the source of TV series";
const artists = "the source of artists";
const albums = "the source of albums";

/** Each kind: its label, input, create route, source, and the reads after its create. */
const kinds = [
  ["movie", { kind: "movie", id: 200_004 }, "movie", movies, ["movie/lookup"]],
  ["series", { kind: "series", id: 100_004 }, "series", series, ["series/lookup"]],
  [
    "artist",
    { kind: "artist", id: "00000000-0000-4000-8000-000000000002" },
    "artist",
    artists,
    ["artist/lookup"],
  ],
  ["album of a new artist", { kind: "album", id: newAlbum }, "album", albums, ["album"]],
  ["album of an artist held", { kind: "album", id: newAlbum }, "album", albums, ["album"]],
] as const;

type Label = (typeof kinds)[number][0];

const defaults: MediaDefaults = {
  movie: { qualityProfile: "Example Bluray" },
  series: { qualityProfile: "Example HD", rootFolder: "/media/example/series" },
  artist: { qualityProfile: "Any" },
  album: { qualityProfile: "Any" },
};

const unknownAdd = {
  recoverable: false,
  remediation:
    "What this add did is unknown. Do not repeat it: ask this server's operator to check what it did.",
};

let lidarr: LidarrInstance;

beforeEach(async () => {
  lidarr = await startLidarrInstance();
});

afterEach(async () => {
  await lidarr.close();
});

/** Files the recorded album candidate under the recorded artist the library holds. */
async function underHeldArtist(): Promise<void> {
  const recorded = (await loadFixture(fixtureRoot, fixturePathFor("lidarr", "album/lookup")))
    .body as Row[];
  const artist = lidarr.artists().find((record) => record.id === heldArtistId);
  if (artist === undefined) throw new Error("Expected the recorded artist");
  lidarr.queueAlbumCandidates([
    recorded.map((record) =>
      record.foreignAlbumId === newAlbum ? { ...record, artist: { ...artist } } : record,
    ),
  ]);
}

interface Sent {
  readonly method: string;
  readonly route: string;
  readonly body: Row | undefined;
}

/**
 * Adds one title over a source that answers every create with `answer` and
 * does not act on it yet: `land` carries out the ones it received, in order.
 */
async function overSource(
  label: Label,
  answer: (init: RequestInit) => Promise<Response>,
  settings: EnvironmentRecord = {},
) {
  const [, input, route] = kinds.find(([name]) => name === label) ?? kinds[0];
  const music = input.kind === "artist" || input.kind === "album";
  if (label === "album of an artist held") await underHeldArtist();
  const source: FetchLike = music ? fetch : (await createMediaInstances()).fetch;
  const sent: Sent[] = [];
  const waiting: (() => Promise<Response>)[] = [];
  const context = createMediaContext(
    {
      fetch: async (url, init) => {
        const method = init.method ?? "GET";
        const path = new URL(url).pathname.replace(/^.*?\/api\/v\d\//u, "");
        const body = typeof init.body === "string" ? (JSON.parse(init.body) as Row) : undefined;
        sent.push({ method, route: path, body });
        if (method !== "POST" || path !== route) return source(url, init);
        const { signal: _, ...unsignalled } = init;
        waiting.push(() => source(url, unsignalled));
        return answer(init);
      },
    },
    defaults,
    { ...(music ? lidarrInstanceEnvironment(lidarr) : allApplicationsEnvironment), ...settings },
    { claims: createDownloadClaims(), clock: systemClock, titleLocks: createTitleLocks() },
  );
  return {
    sent,
    add: () => callMediaTool<AddResult>("media_add", context, input),
    creates: () => sent.filter(({ method }) => method !== "GET"),
    land: async () => {
      const statuses: number[] = [];
      for (const carryOut of waiting.splice(0)) statuses.push((await carryOut()).status);
      return statuses;
    },
  };
}

const lost = async (): Promise<Response> => {
  throw new TypeError("fetch failed");
};

/** Never answers, so the request ends at this server's own deadline. */
const late = (init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

const answered = (body: unknown, status: number) => async () => jsonResponse(body, status);

const unusable = ["unexpected_response", "answered in a way this server cannot use"] as const;

/** Every way a create can fail without proving that it did nothing. */
const failures = [
  ["no answer", lost, "unavailable_application", "is unavailable"],
  ["no answer in time", late, "timeout", "did not answer in time"],
  ["a server failure", answered({ message: "failed" }, 500), ...unusable],
  ["a gateway failure", answered({ message: "failed" }, 503), ...unusable],
  ["an answer that is not JSON", async () => new Response("done", { status: 201 }), ...unusable],
  ["an answer without a record", answered({ accepted: true }, 201), ...unusable],
  ["an empty answer", async () => new Response(null, { status: 201 }), ...unusable],
] as const;

const cases = kinds.flatMap(([label, , , source, reads]) =>
  failures.map(
    ([name, answer, code, message]) =>
      [label, name, answer, { code, message: `${source} ${message}` }, reads] as const,
  ),
);

describe("a create whose outcome is unknown and whose title is not found", () => {
  it.each(cases)(
    "sends the add to the operator (%s, %s)",
    async (label, _, answer, error, reads) => {
      const slow = answer === late ? { ARR_UPSTREAM_TIMEOUT_MS: "1000" } : {};
      const { sent, add, creates } = await overSource(label, answer, slow);

      const { result, content } = await add();

      expect(result.isError).toBe(true);
      expect(content).toEqual({ warnings: [], errors: [{ ...error, ...unknownAdd }] });
      expect(creates()).toHaveLength(1);
      const create = sent.findIndex(({ method }) => method === "POST");
      expect(sent.slice(create + 1).map(({ method, route }) => `${method} ${route}`)).toEqual(
        reads.map((route) => `GET ${route}`),
      );
    },
  );

  const skyHook = "Search for 'example' failed. Unable to communicate with SkyHook. example";
  const radarrApi = "Search for 'example' failed. Unable to communicate with RadarrAPI. example";
  it.each([
    ["movie", radarrApi, "the metadata source of movies is failing"],
    ["series", skyHook, "the metadata source of TV series is failing"],
    ["artist", "LidarrAPI down", "the metadata source of artists is failing"],
    ["album of a new artist", "LidarrAPI down", "the metadata source of albums is failing"],
    ["album of an artist held", "LidarrAPI down", "the metadata source of albums is failing"],
  ] as const)(
    "sends the add to the operator after a failing metadata service (%s)",
    async (label, answer, message) => {
      const outage = answered({ message: answer }, 503);
      const { add, creates } = await overSource(label, outage);

      expect((await add()).content).toEqual({
        warnings: [],
        errors: [{ code: "metadata_unavailable", message, ...unknownAdd }],
      });
      expect(creates()).toHaveLength(1);
    },
  );

  // Why the advice is not to repeat: only finding the title keeps an add from sending a create.
  it.each(kinds)(
    "would send a second create while the first is running and the title is not found (%s)",
    async (label, _input, _route, source) => {
      const { add, creates, land } = await overSource(label, lost);

      const unanswered = {
        code: "unavailable_application",
        message: `${source} is unavailable`,
        ...unknownAdd,
      };
      expect((await add()).content.errors).toEqual([unanswered]);
      expect((await add()).content.errors).toEqual([unanswered]);
      expect(creates()).toHaveLength(2);
      expect(creates()[1]).toEqual(creates()[0]);

      // Once the first has landed, the source refuses the second and an add finds the title.
      expect(await land()).toEqual([201, 400]);
      expect((await add()).content.outcome).toBe("already_in_library");
      expect(creates()).toHaveLength(2);
    },
  );

  it.each(kinds)(
    "keeps the hint of a create that a rate limit refused (%s)",
    async (label, _input, _route, source) => {
      const { add, creates } = await overSource(label, answered({}, 429));

      expect((await add()).content).toEqual({
        warnings: [],
        errors: [
          {
            code: "rate_limit",
            message: `${source} is limiting requests`,
            recoverable: true,
            remediation: "Wait before retrying.",
          },
        ],
      });
      expect(creates()).toHaveLength(1);
    },
  );
});
