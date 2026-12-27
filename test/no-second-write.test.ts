import { describe, expect, it } from "vitest";
import { importable, type Upstream, upstream } from "./support/held-writes.js";
import { onlyOutcome } from "./support/mutation-matrix/activity-cases.js";

/**
 * When a write is sent, and how its receipt settles, where the same write is
 * already under way or nothing was sent at all.
 */

const importing = async (given: Upstream) => ({
  mode: "apply",
  candidates: [(await importable(given)).reference],
  importMode: "copy",
});

describe("an import whose scan failed before its command", () => {
  it("settles failed, and the same call then imports once", async () => {
    const given = await upstream();
    const args = await importing(given);
    let scans = 0;
    // The validation reads the scan and has it re-decided; the submission
    // then reads it once more, and that is the read that fails.
    given.wire.answer = (route, method) => {
      if (route !== "manualimport" || method !== "GET") {
        return undefined;
      }
      scans += 1;
      return scans === 2 ? Promise.reject(new Error("connection reset")) : undefined;
    };

    const failed = await given.run("arr_import_execute", args);

    expect(scans).toBe(2);
    expect(onlyOutcome(failed).error?.code).toBe("unavailable_application");
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(given.wire.writes).toEqual([]);

    const retried = await given.run("arr_import_execute", args);

    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["POST command"]);
  });
});
