import { beforeAll, describe, expect, it } from "vitest";
import type { ApplicationId } from "../src/applications.js";
import { reportCapabilities } from "../src/tools/capabilities.js";
import { operationDefinitions } from "../src/tools/operations.js";
import type { VersionedFixture } from "./support/fixtures.js";
import {
  applicationForUrl,
  createTestToolContext,
  jsonResponse,
  lidarrEnvironment,
  loadStatusFixtures,
} from "./support/tool-context.js";

/**
 * Which operations serve Lidarr, as their written-out support lists state.
 *
 * Lidarr is served for reads, for the library writes its profile has builders
 * for, and for the job tools that follow the commands a rename or a move
 * starts. Every operation that searches, grabs, resolves a queue row, changes
 * activity, imports, or edits a file's metadata leaves it off its list, so a
 * caller naming Lidarr for one is refused as an unsupported capability before
 * anything is read.
 */

let statusFixtures: ReadonlyMap<ApplicationId, VersionedFixture<Record<string, unknown>>>;

beforeAll(async () => {
  statusFixtures = await loadStatusFixtures();
});

const served = operationDefinitions.filter((operation) =>
  operation.applications.includes("lidarr"),
);

/** The writes Lidarr is served by, and the job tools that follow what they start. */
const servedWrites = [
  "library.change.add_media",
  "library.change.set_monitoring",
  "library.change.edit_media",
  "library.change.delete_media",
  "library.change.delete_file",
  "library.change.rename",
  "library.change.move_media",
  "job.cancel",
];

describe("the operations Lidarr is served by", () => {
  it("are reads, apart from the library writes and the job cancellation the changes name", () => {
    expect(served.length).toBeGreaterThan(0);
    for (const operation of served) {
      if (!servedWrites.includes(operation.id)) {
        expect(operation.sideEffect, operation.id).toBe("read");
      }
    }
  });

  it("are exactly the library, activity, and configuration reads the change names", () => {
    expect(served.map((operation) => operation.id)).toEqual([
      "library.query.artists",
      "library.query.albums",
      "library.query.tracks",
      "library.query.track_files",
      "library.query.missing_albums",
      "library.query.cutoff_unmet_albums",
      "library.query.calendar",
      "library.query.lookup",
      "activity.query.queue_status",
      "activity.query.queue",
      "activity.query.queue_details",
      "activity.query.history",
      "activity.query.blocklist",
      "activity.query.health",
      "activity.query.commands",
      "activity.query.disk_space",
      "config.observe.indexers",
      "config.observe.download_clients",
      "config.observe.notifications",
      "config.observe.import_lists",
      "config.observe.metadata",
      "config.observe.quality_profiles",
      "config.observe.custom_formats",
      "config.observe.release_profiles",
      "config.observe.delay_profiles",
      "config.observe.metadata_profiles",
      "config.observe.tags",
      "config.observe.root_folders",
      "config.observe.remote_path_mappings",
      "config.observe.import_list_exclusions",
      "job.get",
      "library.change.add_media",
      "library.change.set_monitoring",
      "library.change.edit_media",
      "library.change.delete_media",
      "library.change.delete_file",
      "library.change.rename",
      "library.change.move_media",
      "job.cancel",
    ]);
  });

  it("leave out every other operation that writes, starts, or cancels anything", () => {
    const refused = operationDefinitions.filter(
      (operation) => !operation.applications.includes("lidarr"),
    );
    for (const operation of operationDefinitions) {
      if (operation.sideEffect !== "read" && !servedWrites.includes(operation.id)) {
        expect(refused, operation.id).toContain(operation);
      }
    }
    for (const id of ["library.change.update_file_metadata", "import.inspect.queue_item"]) {
      expect(
        refused.map((operation) => operation.id),
        id,
      ).toContain(id);
    }
  });
});

describe("arr_capabilities for a configured Lidarr", () => {
  it("reports it available at its recorded version, with the reads it serves", async () => {
    const context = createTestToolContext({
      environment: lidarrEnvironment,
      fetch: async (url) => {
        const fixture = statusFixtures.get(applicationForUrl(url));
        return jsonResponse(fixture?.body);
      },
    });

    const result = await reportCapabilities(context, ["lidarr"], "full");
    const [outcome] = result.applications;
    expect(outcome?.application).toBe("lidarr");
    const report = outcome?.data;
    expect(report?.state).toBe("available");
    expect(report?.version).toBe("3.1.6.5079");
    expect(report?.supportedOperations.map((operation) => operation.variant)).toContain(
      "metadata_profiles",
    );
    // An operation whose list leaves Lidarr out is not offered for it at all:
    // no search, grab, queue resolution, activity change, or import.
    expect(new Set(report?.supportedOperations.map((operation) => operation.tool))).toEqual(
      new Set([
        "arr_library_query",
        "arr_activity_query",
        "arr_config_observe",
        "arr_job_get",
        "arr_library_change",
        "arr_job_cancel",
      ]),
    );
    expect(
      report?.supportedOperations
        .filter((operation) => operation.tool === "arr_library_change")
        .map((operation) => operation.variant),
    ).toEqual([
      "add_media",
      "set_monitoring",
      "edit_media",
      "delete_media",
      "delete_file",
      "rename",
      "move_media",
    ]);
  });
});
