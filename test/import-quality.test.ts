import { beforeAll, describe, expect, it } from "vitest";
import { fileIdentity, reprocessCandidate } from "../src/adapters/import/candidates.js";
import { submitManualImport } from "../src/adapters/import/execute.js";
import { activityFixture } from "./support/activity.js";
import { jsonResponse, libraryHarness } from "./support/library.js";

/**
 * A scanned quality, sent back whole.
 *
 * An uncorrected reprocess or import tells the instance the quality its own
 * scan reported, and the instance reads that quality by its number: a quality
 * sent without `quality.id` reads as no quality at all. So what the scan said
 * goes back exactly as it said it — the number, the revision's `real`, and
 * anything else — over the recorded scans of both applications, which carry
 * each.
 */

type Row = Record<string, unknown>;

/** The queue row each recorded scan was read through, and the media it is filed under. */
const tracked = {
  sonarr: { queueItemId: 502, mediaId: 12 },
  radarr: { queueItemId: 601, mediaId: 8 },
} as const;

const scans = new Map<string, readonly Row[]>();
const queues = new Map<string, unknown>();

beforeAll(async () => {
  for (const application of ["sonarr", "radarr"] as const) {
    scans.set(application, await activityFixture<Row[]>(application, "manualimport"));
    queues.set(application, await activityFixture(application, "queue/details"));
  }
});

function instance(application: "sonarr" | "radarr") {
  const reprocessed: Row[] = [];
  const commands: Row[] = [];
  const harness = libraryHarness(application, (call) => {
    const path = call.url.pathname;
    const method = call.init.method ?? "GET";
    if (path.endsWith("/manualimport")) {
      if (method === "POST") {
        const sent = JSON.parse(String(call.init.body)) as Row[];
        reprocessed.push(...sent);
        return jsonResponse(sent);
      }
      return jsonResponse(scans.get(application));
    }
    if (path.endsWith("/queue/details")) {
      return jsonResponse(queues.get(application));
    }
    if (path.endsWith("/command") && method === "POST") {
      commands.push(JSON.parse(String(call.init.body)) as Row);
      return jsonResponse({ id: 7701, name: "ManualImport", status: "queued" });
    }
    return jsonResponse({ message: "unexpected route" }, 404);
  });
  return { client: harness.client, reprocessed, commands };
}

for (const application of ["sonarr", "radarr"] as const) {
  describe(`an uncorrected ${application} manual-import row`, () => {
    const scanned = () => {
      const [row] = scans.get(application) ?? [];
      if (row === undefined || typeof row.path !== "string") {
        throw new Error("Expected a recorded scan row with a path");
      }
      return { identity: fileIdentity(row.path), quality: row.quality };
    };
    const origin = { sourceKind: "tracked_download", ...tracked[application] } as const;

    it("is reprocessed with the quality its scan reported, whole", async () => {
      const { identity, quality } = scanned();
      expect(quality).toMatchObject({ quality: { id: expect.any(Number) }, revision: { real: 0 } });
      const running = instance(application);

      const result = await reprocessCandidate(running.client, application, origin, identity, {});
      expect(result.status).toBe("ok");
      expect(running.reprocessed[0]?.quality).toEqual(quality);
    });

    it("is imported with the quality its scan reported, whole", async () => {
      const { identity, quality } = scanned();
      const running = instance(application);

      const submission = await submitManualImport(
        running.client,
        application,
        [{ origin, identity, patch: {} }],
        "auto",
      );
      expect(submission.status).toBe("ok");
      const [file] = (running.commands[0]?.files ?? []) as Row[];
      expect(file?.quality).toEqual(quality);
    });
  });
}
