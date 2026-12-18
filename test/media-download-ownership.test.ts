import { beforeEach, describe, expect, it, vi } from "vitest";
import { createManualClock } from "../src/state/clock.js";
import { createDownloadClaims } from "../src/state/download-claims.js";
import { ownsDownloads, type TitleKind } from "../src/tools/media/kinds.js";
import type { FixResult, StatusResult } from "../src/tools/media/schemas.js";
import { callMediaTool, createMediaContext, noMediaDefaults } from "./support/media.js";
import { type ActivityInstances, createActivityInstances } from "./support/media-activity.js";
import { allApplicationsEnvironment } from "./support/tool-context.js";

/**
 * A title whose kind is not the one its application's queue and history rows
 * are filed under is never matched to those rows by its library identifier.
 *
 * Today each application serves one kind, which owns its downloads, so the
 * case is built with a test-only declaration in which sonarr's downloads are
 * reported as another kind: the series kind then shares its application with
 * the kind that owns them, as a kind added beside it would. Series 100001 is
 * library record 12, which the recorded queue and history do name — exactly
 * the overlap that must not be read as the series' own.
 */
vi.mock("../src/tools/media/kinds.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/tools/media/kinds.js")>();
  const downloadKindFor = { ...actual.downloadKindFor, sonarr: "movie" } as const;
  return {
    ...actual,
    downloadKindFor,
    // The real gate, over the test-only table.
    ownsDownloads: (kind: TitleKind) => actual.ownsDownloads(kind, downloadKindFor),
  };
});

let instances: ActivityInstances;

beforeEach(async () => {
  instances = await createActivityInstances();
});

function context() {
  return createMediaContext(instances, noMediaDefaults, allApplicationsEnvironment, {
    claims: createDownloadClaims(),
    clock: createManualClock(Date.parse("2026-11-07T00:00:00Z")),
  });
}

/** The sonarr routes read, in order. */
function sonarrRoutes(): string[] {
  return instances.requests
    .filter((request) => request.application === "sonarr")
    .map((request) => request.route);
}

describe("a kind that does not own its application's downloads", () => {
  it("is what the gate says of the test-only table, which is the real gate", () => {
    expect(ownsDownloads("series")).toBe(false);
    expect(ownsDownloads("movie")).toBe(true);
  });

  it("lists none of them in one title's status", async () => {
    const { content } = await callMediaTool<StatusResult>("media_status", context(), {
      kind: "series",
      id: 100_001,
    });
    expect(content.in_library).toBe(true);
    expect(content.downloads).toEqual([]);
    expect(content.downloads_total).toBeUndefined();
    expect(sonarrRoutes()).not.toContain("queue/details");
  });

  it("fixes none of them", async () => {
    const { content } = await callMediaTool<FixResult>("media_fix", context(), {
      kind: "series",
      id: 100_001,
    });
    expect(content.downloads).toEqual([]);
    expect(content.remaining).toBe(0);
    expect(content.errors).toEqual([]);
    expect(sonarrRoutes()).not.toContain("queue/details");
    expect(instances.mutations()).toEqual([]);
  });

  it("reports none of its queue or history in the overview, and still reads its titles and calendar", async () => {
    const { content } = await callMediaTool<StatusResult>("media_status", context(), {});
    expect(content.downloads?.filter((download) => download.kind === "series")).toEqual([]);
    expect(content.imported?.filter((title) => title.kind === "series")).toEqual([]);
    // Movies are unaffected.
    expect(content.downloads?.some((download) => download.kind === "movie")).toBe(true);
    const routes = sonarrRoutes();
    expect(routes).not.toContain("queue");
    expect(routes).not.toContain("history");
    expect(routes).toContain("series");
    expect(routes).toContain("calendar");
  });
});
