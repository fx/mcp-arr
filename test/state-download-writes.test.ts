import { describe, expect, it } from "vitest";
import { createDownloadWrites } from "../src/state/download-writes.js";
import { createWorkflowState } from "../src/state/workflow.js";

describe("the count of writes sent to downloads", () => {
  const own = { application: "sonarr", mediaId: 12, downloadIdentity: "a" } as const;

  it.each([
    ["the same download", { ...own }, false],
    ["the same download under another record", { ...own, mediaId: 13 }, false],
    ["another download", { ...own, downloadIdentity: "b" }, true],
    ["the same digest at another application", { ...own, application: "radarr" }, true],
    ["an unknown download of the same record", { ...own, downloadIdentity: undefined }, false],
    ["an unknown download of no known record", { application: "sonarr" }, false],
    [
      "an unknown download of another record",
      { application: "sonarr", mediaId: 13, downloadIdentity: undefined },
      true,
    ],
  ] as const)("answers for a write beside one to %s", (_case, other, only) => {
    const writes = createDownloadWrites();
    writes.record(own);
    expect(writes.isOnly(own)).toBe(true);

    writes.record(other);
    expect(writes.isOnly(own)).toBe(only);

    writes.takeBack(other);
    expect(writes.isOnly(own)).toBe(true);
  });

  it("never answers yes for a write whose own download is unknown", () => {
    const writes = createDownloadWrites();
    const unknown = { application: "sonarr", mediaId: 12 } as const;
    writes.record(unknown);

    expect(writes.isOnly(unknown)).toBe(false);
  });

  it("answers no for an application once one of its writes could not be counted", () => {
    const writes = createDownloadWrites(1);
    writes.record(own);
    const uncounted = { ...own, downloadIdentity: "b" };
    writes.record(uncounted);
    const elsewhere = { ...own, application: "radarr" } as const;
    writes.record(elsewhere);

    expect(writes.isOnly(own)).toBe(false);
    expect(writes.isOnly(uncounted)).toBe(false);
    expect(writes.isOnly(elsewhere)).toBe(true);

    writes.takeBack(own);
    expect(writes.isOnly(uncounted)).toBe(false);
  });

  it("is held by the workflow state, one per process", () => {
    const state = createWorkflowState();
    state.downloadWrites.record(own);

    expect(state.downloadWrites.isOnly({ ...own })).toBe(false);
    expect(createWorkflowState().downloadWrites.isOnly({ ...own })).toBe(true);
  });
});
