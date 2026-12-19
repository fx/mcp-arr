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
 * Lidarr is served for reads — import inspection and reprocessing of a download
 * or an artist's folder among them — for release searches, grabs, and automatic
 * searches, for the guarded album import, for the writes to existing library
 * records its profile has builders for, and for the job tools that follow and
 * cancel the commands it runs. Every operation that adds or moves a record,
 * edits a file's metadata, resolves a queue row, or changes activity leaves it
 * off its list, so a caller naming Lidarr for one is refused as an unsupported
 * capability before anything is read.
 */

let statusFixtures: ReadonlyMap<ApplicationId, VersionedFixture<Record<string, unknown>>>;

beforeAll(async () => {
  statusFixtures = await loadStatusFixtures();
});

const served = operationDefinitions.filter((operation) =>
  operation.applications.includes("lidarr"),
);

/** The operations Lidarr is served by that are not reads, each named by the change that extends it. */
const servedWrites = [
  "release.search.lidarr_album",
  "release.search.lidarr_artist",
  "search.start.lidarr_album",
  "search.start.lidarr_artist",
  "search.start.missing",
  "search.start.cutoff_unmet",
  "release.grab",
  "import.execute",
  "library.change.set_monitoring",
  "library.change.edit_media",
  "library.change.delete_media",
  "library.change.delete_file",
  "library.change.rename",
  "job.cancel",
];

describe("the operations Lidarr is served by", () => {
  it("are reads, apart from the searches, the grab, the import, the record writes, and the job cancellation", () => {
    expect(served.length).toBeGreaterThan(0);
    for (const operation of served) {
      if (!servedWrites.includes(operation.id)) {
        expect(operation.sideEffect, operation.id).toBe("read");
      }
    }
  });

  it("are exactly the reads, imports, searches, grab, record writes, and job operations the changes name", () => {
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
      "release.search.lidarr_album",
      "release.search.lidarr_artist",
      "import.inspect.queue_item",
      "import.inspect.library_context",
      "import.inspect.candidate_reprocess",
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
      "search.start.lidarr_album",
      "search.start.lidarr_artist",
      "search.start.missing",
      "search.start.cutoff_unmet",
      "release.grab",
      "import.execute",
      "library.change.set_monitoring",
      "library.change.edit_media",
      "library.change.delete_media",
      "library.change.delete_file",
      "library.change.rename",
      "job.cancel",
    ]);
  });

  it("leave out every other operation that writes to an instance or starts anything", () => {
    const refused = operationDefinitions.filter(
      (operation) => !operation.applications.includes("lidarr"),
    );
    for (const operation of operationDefinitions) {
      if (operation.sideEffect !== "read" && !servedWrites.includes(operation.id)) {
        expect(refused, operation.id).toContain(operation);
      }
    }
    for (const id of [
      "library.change.add_media",
      "library.change.update_file_metadata",
      "library.change.move_media",
    ]) {
      expect(
        refused.map((operation) => operation.id),
        id,
      ).toContain(id);
    }
  });
});

describe("arr_capabilities for a configured Lidarr", () => {
  it("reports it available at its recorded version, with the operations it serves", async () => {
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
    expect(
      report?.supportedOperations
        .filter((operation) => operation.sideEffect !== "read")
        .map((operation) => operation.tool),
    ).toEqual([
      "arr_release_search",
      "arr_release_search",
      "arr_search_start",
      "arr_search_start",
      "arr_search_start",
      "arr_search_start",
      "arr_release_grab",
      "arr_import_execute",
      "arr_library_change",
      "arr_library_change",
      "arr_library_change",
      "arr_library_change",
      "arr_library_change",
      "arr_job_cancel",
    ]);
    expect(report?.supportedOperations.map((operation) => operation.variant)).toContain(
      "metadata_profiles",
    );
    // An operation whose list leaves Lidarr out is not offered for it at all:
    // no add, move, file-metadata edit, queue resolution, or activity change.
    expect(new Set(report?.supportedOperations.map((operation) => operation.tool))).toEqual(
      new Set([
        "arr_library_query",
        "arr_activity_query",
        "arr_import_inspect",
        "arr_config_observe",
        "arr_release_search",
        "arr_search_start",
        "arr_release_grab",
        "arr_import_execute",
        "arr_job_get",
        "arr_library_change",
        "arr_job_cancel",
      ]),
    );
  });
});
