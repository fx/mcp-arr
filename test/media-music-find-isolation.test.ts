import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/http/client.js";
import { findTitles } from "../src/tools/media/find.js";
import { type LidarrInstance, startLidarrInstance } from "./support/lidarr-instance.js";
import { createMediaContext, createMediaInstances, type MediaInstances } from "./support/media.js";
import { allApplicationsEnvironment } from "./support/tool-context.js";

/** Search every configured kind together, with music from a loopback double. */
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
    expect([...new Set(result.titles.map((title) => title.kind))]).toEqual([
      "movie",
      "series",
      "artist",
    ]);
    expect(result.unavailable).toEqual([
      { kind: "album", error: expect.objectContaining({ code: "unavailable_application" }) },
    ]);
  });
});
