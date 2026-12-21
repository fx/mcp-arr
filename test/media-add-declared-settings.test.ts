import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddResult } from "../src/tools/media/schemas.js";
import { fixtureBody } from "./support/library.js";
import {
  callMediaTool,
  createMediaContext,
  createMediaInstances,
  type MediaInstances,
} from "./support/media.js";

/**
 * An add of a kind that declares only a root folder, built with a test-only
 * declaration in which movies choose no quality profile: the quality profiles
 * are then read only to report the resolution, so a failed read costs the
 * result its resolution and never the add. Movie 200004 is the recorded
 * candidate that is not yet in the library.
 */
vi.mock("../src/tools/media/kinds.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/tools/media/kinds.js")>();
  const movie = { ...actual.kindProfiles.movie, settings: ["rootFolder"] };
  return {
    ...actual,
    profileForKind: (kind: keyof typeof actual.kindProfiles) =>
      ({ ...actual.kindProfiles, movie })[kind],
  };
});

let instances: MediaInstances;

beforeEach(async () => {
  instances = await createMediaInstances();
});

function add() {
  return callMediaTool<AddResult>(
    "media_add",
    createMediaContext(instances, { movie: {}, series: {}, artist: {}, album: {} }),
    { kind: "movie", id: 200_004 },
  );
}

describe("an add of a kind that does not choose a quality profile", () => {
  it("proceeds without a resolution when the quality profiles cannot be read", async () => {
    // The candidate proposes a profile of its own, one the instance does not
    // list, so a profile this server chose could not pass for it.
    const proposed = 7;
    const candidate = instances.catalog("radarr").find((entry) => entry.tmdbId === 200_004);
    if (candidate === undefined) {
      throw new Error("No recorded candidate 200004");
    }
    candidate.qualityProfileId = proposed;
    const instanceProfiles = (
      await fixtureBody<readonly { readonly id: number }[]>("radarr", "qualityprofile")
    ).map((profile) => profile.id);
    expect(instanceProfiles).not.toContain(proposed);

    instances.failRoute("radarr", "qualityprofile", 500);
    const { content } = await add();
    expect(content.errors).toEqual([]);
    expect(content.outcome).toBe("added");
    expect(content.resolution).toBeUndefined();
    expect(content.warnings).toEqual([
      "the resolution this title already targets could not be read, so none is reported",
    ]);
    const [create, ...others] = instances.writes();
    expect(others).toEqual([]);
    expect(create?.method).toBe("POST");
    expect(create?.body?.rootFolderPath).toBe("/media/example/movies");
    // Nothing chose a profile, so the candidate's own is sent unchanged.
    expect(create?.body?.qualityProfileId).toBe(proposed);
  });

  it("is never refused over a quality profile it does not choose", async () => {
    // Two profiles and none configured would be ambiguous for a kind that
    // chose one; this kind adds with the instance's only root folder.
    const { content } = await add();
    expect(content.errors).toEqual([]);
    expect(content.outcome).toBe("added");
  });
});
