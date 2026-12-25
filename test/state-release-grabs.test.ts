import { describe, expect, it } from "vitest";
import { createReleaseGrabs } from "../src/state/release-grabs.js";
import { createWorkflowState } from "../src/state/workflow.js";

describe("the releases being grabbed and those whose answer was lost", () => {
  const release = { application: "sonarr", guid: "example-guid", indexerId: 1 } as const;

  it("holds a release while it is sent, and no longer once it is settled", () => {
    const grabs = createReleaseGrabs();
    expect(grabs.heldBy(release, 0)).toBeUndefined();

    grabs.claim(release);
    expect(grabs.heldBy({ ...release }, 0)).toBe("in_flight");

    grabs.settle(release, false);
    expect(grabs.heldBy(release, 0)).toBeUndefined();
    expect(grabs.losses(release)).toBe(0);
  });

  it("holds a lost release from whoever does not know of every loss", () => {
    const grabs = createReleaseGrabs();
    grabs.claim(release);
    grabs.settle(release, true);
    expect(grabs.losses(release)).toBe(1);
    expect(grabs.heldBy(release, 0)).toBe("lost");
    expect(grabs.heldBy(release, 1)).toBeUndefined();

    grabs.claim(release);
    expect(grabs.heldBy(release, 0)).toBe("lost");
    expect(grabs.heldBy(release, 1)).toBe("in_flight");

    grabs.settle(release, true);
    expect(grabs.heldBy(release, 1)).toBe("lost");
    expect(grabs.heldBy(release, 2)).toBeUndefined();
  });

  it.each([
    ["at another application", { ...release, application: "radarr" }],
    ["from another indexer", { ...release, indexerId: 2 }],
    ["from no named indexer", { ...release, indexerId: undefined }],
    ["with another identifier", { ...release, guid: "example-guid-2" }],
  ] as const)("tells a release from one %s", (_case, other) => {
    const grabs = createReleaseGrabs();
    grabs.claim(release);
    expect(grabs.heldBy(other, 0)).toBeUndefined();

    grabs.claim(other);
    grabs.settle(other, true);
    expect(grabs.losses(other)).toBe(1);
    expect(grabs.heldBy(release, 0)).toBe("in_flight");
  });

  it("is held by the workflow state, one per process", () => {
    const state = createWorkflowState();
    state.releaseGrabs.claim(release);

    expect(state.releaseGrabs.heldBy(release, 0)).toBe("in_flight");
    expect(createWorkflowState().releaseGrabs.heldBy(release, 0)).toBeUndefined();
  });
});
