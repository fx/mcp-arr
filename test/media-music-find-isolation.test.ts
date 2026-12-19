import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../src/http/client.js";
import { findTitles } from "../src/tools/media/find.js";
import { type LidarrInstance, startLidarrInstance } from "./support/lidarr-instance.js";
import { createMediaContext, createMediaInstances, type MediaInstances } from "./support/media.js";
import { allApplicationsEnvironment } from "./support/tool-context.js";

/**
 * `media_find` searching an unpublished music kind beside a published one, as
 * it will once the kinds are published: built with a test-only list of the
 * configured kinds in which the album kind is searched with the movie kind
 * when no kind is named. Movies come from the recorded Radarr fixtures;
 * albums from a loopback double holding the recorded Lidarr library.
 */
vi.mock("../src/tools/media/probe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/tools/media/probe.js")>();
  return { ...actual, configuredKinds: () => ["movie", "album"] };
});

let instances: MediaInstances;
let lidarr: LidarrInstance;

beforeEach(async () => {
  instances = await createMediaInstances();
  lidarr = await startLidarrInstance();
});

afterEach(async () => {
  await lidarr.close();
});

describe("a music kind whose membership read fails", () => {
  it("fails on its own, and the other kinds' titles are still returned", async () => {
    const fetch: FetchLike = (input, init) =>
      String(input).startsWith(lidarr.url)
        ? globalThis.fetch(input, init)
        : instances.fetch(input, init);
    const context = createMediaContext({ fetch }, undefined, {
      ...allApplicationsEnvironment,
      LIDARR_URL: lidarr.url,
      LIDARR_API_KEY: lidarr.apiKey,
    });
    // The album route the membership read uses failing: an unobserved state.
    lidarr.fail({ method: "GET", route: "album", status: 503, body: {} });

    const result = await findTitles(context, { text: "Example" });

    expect(result.errors).toEqual([]);
    expect(result.titles.length).toBeGreaterThan(0);
    expect(result.titles.every((title) => title.kind === "movie")).toBe(true);
    expect(result.unavailable).toEqual([
      { kind: "album", error: expect.objectContaining({ code: "unexpected_response" }) },
    ]);
  });
});
