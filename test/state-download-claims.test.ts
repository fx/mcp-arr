import { describe, expect, it } from "vitest";
import {
  createDownloadClaims,
  folderTarget,
  maxDownloadClaims,
  type PendingOutcome,
} from "../src/state/download-claims.js";
import { createWorkflowState } from "../src/state/workflow.js";

function started(commandId: string | undefined): PendingOutcome {
  return {
    action: "import",
    application: "sonarr",
    commandId,
    attemptedAt: 0,
    mediaId: 12,
    kind: "series",
    unitIds: [1003],
  };
}

describe("download claims", () => {
  it("lets one caller hold a download and tells the next that it is held", () => {
    const claims = createDownloadClaims();

    expect(claims.tryClaim("sonarr\u0000id:a")).toBe("claimed");
    expect(claims.tryClaim("sonarr\u0000id:a")).toBe("held");
    expect(claims.tryClaim("sonarr\u0000id:b")).toBe("claimed");
    expect(claims.size).toBe(2);

    claims.release("sonarr\u0000id:a");
    expect(claims.tryClaim("sonarr\u0000id:a")).toBe("claimed");
  });

  it("keeps a claim for the import it started until that very import is released", () => {
    const claims = createDownloadClaims();
    const first = started("7001");
    expect(claims.refusal("key")).toBeUndefined();
    claims.tryClaim("key");
    expect(claims.refusal("key")).toBe("held");
    claims.markPending("key", first);

    expect(claims.refusal("key")).toBe("held");
    expect(claims.pendingOf("key")).toBe(first);
    expect(claims.tryClaim("key")).toBe("held");

    // A refresh of a different import cannot release this one.
    claims.releasePending("key", started("7001"));
    expect(claims.pendingOf("key")).toBe(first);

    claims.releasePending("key", first);
    expect(claims.pendingOf("key")).toBeUndefined();
    expect(claims.tryClaim("key")).toBe("claimed");
  });

  it("holds an import whose answer was lost like any other", () => {
    const claims = createDownloadClaims();
    const uncertain = started(undefined);
    claims.tryClaim("key");
    claims.markPending("key", uncertain);

    expect(claims.pendingOf("key")?.commandId).toBeUndefined();
    expect(claims.tryClaim("key")).toBe("held");
    expect(claims.pending()).toEqual([["key", uncertain]]);
  });

  it("lists every claim waiting on an import, and no other", () => {
    const claims = createDownloadClaims();
    claims.tryClaim("acting");
    claims.tryClaim("importing");
    claims.markPending("importing", started("9"));

    expect(claims.pending()).toEqual([["importing", started("9")]]);
  });

  it("refreshes only conflicting holders and counts a shared source blocker once", () => {
    const claims = createDownloadClaims();
    for (const key of ["fix", "sibling", "album"]) claims.tryClaim(key);
    claims.tryClaimTargets("fix", ["entry", "download"], ["artist"]);
    claims.tryClaimTargets("sibling", ["other"], ["artist"]);
    claims.tryClaimTargets("album", ["destination"], ["artist"]);
    claims.markPending("fix", started("1"));
    claims.markPending("sibling", started("2"));
    claims.markPending("album", started("3"));
    expect(claims.pending("destination", ["entry", "download", "artist"])).toEqual([
      ["fix", started("1")],
      ["album", started("3")],
    ]);
    expect(claims.pending(["artist", "entry"])).toEqual(claims.pending());
    expect(claims.pending([], ["artist"])).toEqual([]);
    // When the claim limit is reached, refresh all owners even with shared keys.
    expect(claims.pending(undefined, ["entry"])).toEqual(claims.pending());
  });

  it("does not release a claim another call took after an import ended", () => {
    const claims = createDownloadClaims();
    const ended = started("1");
    claims.tryClaim("key");
    claims.markPending("key", ended);
    claims.releasePending("key", ended);
    expect(claims.tryClaim("key")).toBe("claimed");

    // A second refresh of the ended import arrives late.
    claims.releasePending("key", ended);
    expect(claims.tryClaim("key")).toBe("held");
  });

  it("claims an import's targets all or none, and releases them with the download", () => {
    const claims = createDownloadClaims();
    claims.tryClaim("one");
    claims.tryClaim("two");

    expect(claims.tryClaimTargets("one", ["episode:1", "episode:2"])).toBe(true);
    // Asking again for the targets it already holds is no conflict.
    expect(claims.tryClaimTargets("one", ["episode:2"])).toBe(true);
    expect(claims.tryClaimTargets("two", ["episode:2", "episode:3"])).toBe(false);
    expect(claims.targetHeldByOther("two", "episode:3")).toBe(false);
    expect(claims.targetHeldByOther("two", "episode:1")).toBe(true);
    expect(claims.targetHeldByOther("one", "episode:1")).toBe(false);

    claims.release("one");
    expect(claims.tryClaimTargets("two", ["episode:2", "episode:3"])).toBe(true);
  });

  it("shares a target through dispatch without taking a slot or releasing a later owner", () => {
    const claims = createDownloadClaims(1);
    claims.tryClaim("bulk");
    const first = claims.tryShareTarget("files");
    const second = claims.tryShareTarget("files");
    if (!first || !second) throw new Error("Expected both writes to share the target");
    const holders = [...claims.blockingClaims(["files"], [])];
    expect(holders).toHaveLength(2);
    expect(claims.pendingForTarget("files")).toBeUndefined();
    expect(claims.size).toBe(1);
    first();
    expect(holders.map((h) => h.current())).toEqual([false, true]);
    expect(claims.tryClaimTargets("bulk", ["files"])).toBe(false);
    second();
    expect(claims.tryClaimTargets("bulk", ["files", "album"])).toBe(true);
    expect(claims.tryShareTarget("files")).toBeUndefined();
    claims.markPending("bulk", started("1"), ["files"]);
    const fresh = claims.tryShareTarget("files");
    if (!fresh) throw new Error("Expected file marker to be free");
    second();
    expect(claims.targetHeldByOther("bulk", "files")).toBe(true);
    expect(claims.targetHeldByOther("other", "album")).toBe(true);
    fresh();
    expect(claims.targetHeldByOther("bulk", "files")).toBe(false);
  });

  it("admits sibling imports but excludes a folder deletion until the last import ends", () => {
    const claims = createDownloadClaims();
    for (const key of ["a", "b", "remove"]) claims.tryClaim(key);
    expect(claims.tryClaimTargets("a", ["album:1"], ["artist:1", "entry:1"])).toBe(true);
    expect(claims.tryClaimTargets("b", ["album:2"], ["artist:1", "entry:1"])).toBe(true);
    claims.release("a");
    expect(claims.tryClaimTargets("remove", ["entry:1"])).toBe(false);
    expect(claims.tryClaimTargets("remove", ["artist:1"])).toBe(false);
    claims.release("b");
    expect(claims.tryClaimTargets("remove", ["artist:1"])).toBe(true);
    claims.tryClaim("c");
    expect(claims.targetHeldByOther("c", "album:3", ["artist:1"])).toBe(true);
    expect(claims.tryClaimTargets("c", ["album:3"], ["artist:1", "entry:1"])).toBe(false);
    expect(claims.tryClaimTargets("c", ["album:3"], ["artist:2"])).toBe(true);
  });

  it("upgrades a shared folder claim only after its last sibling releases it", () => {
    const claims = createDownloadClaims();
    const folder = folderTarget("lidarr", 1);
    for (const key of ["a", "b", "c"]) claims.tryClaim(key);
    expect(claims.tryClaimTargets("a", ["album:1"], [folder])).toBe(true);
    expect(claims.tryClaimTargets("b", ["album:2"], [folder])).toBe(true);

    expect(claims.tryClaimTargets("a", ["file", folder], ["source"])).toBe(false);
    expect(claims.tryClaimTargets("b", ["file", "source"])).toBe(true);
    claims.release("b");
    expect(claims.tryClaimTargets("c", [folder])).toBe(false);

    expect(claims.tryClaimTargets("a", [folder])).toBe(true);
    expect(claims.tryClaimTargets("c", ["album:3"], [folder])).toBe(false);
    claims.release("a");
    expect(claims.tryClaimTargets("c", [folder, "album:1"])).toBe(true);
  });

  it("only lets an acting owner reserve targets or start waiting for an outcome", () => {
    const claims = createDownloadClaims(1);
    claims.tryClaim("one");
    expect(claims.tryClaim("two")).toBe("full");
    expect(claims.tryClaimTargets("two", ["album"], ["artist"])).toBe(false);
    claims.markPending("two", started("2"));
    expect(claims.size).toBe(1);
    expect(claims.tryClaimTargets("one", [], ["artist"])).toBe(false);
    expect(claims.tryClaimTargets("one", ["album"], ["artist"])).toBe(true);
    const first = started("1");
    claims.markPending("one", first);
    expect(claims.tryClaimTargets("one", ["extra"], ["source"])).toBe(false);
    claims.markPending("one", started("3"));
    claims.releasePending("one", first);
    expect(claims.tryClaim("two")).toBe("claimed");
    expect(claims.tryClaimTargets("two", ["album", "artist", "extra", "source"])).toBe(true);
  });

  it("reserves nothing on either kind of conflict and never downgrades an exclusive hold", () => {
    const claims = createDownloadClaims();
    for (const key of ["a", "b", "c"]) claims.tryClaim(key);
    expect(claims.tryClaimTargets("a", ["entry"], ["artist"])).toBe(true);
    expect(claims.tryClaimTargets("a", ["track"], ["entry"])).toBe(true);
    expect(claims.tryClaimTargets("b", ["album"], ["source", "entry"])).toBe(false);
    expect(claims.tryClaimTargets("b", ["file", "artist"], ["other"])).toBe(false);
    expect(claims.tryClaimTargets("c", ["album", "source", "file", "other"])).toBe(true);
  });

  it("keeps the current shared claim when a refresh of an earlier import arrives late", () => {
    const claims = createDownloadClaims();
    const folder = folderTarget("lidarr", 1);
    const ended = started("1");
    const current = started("2");
    claims.tryClaim("sibling");
    claims.tryClaimTargets("sibling", ["other"], [folder]);
    for (const outcome of [ended, current]) {
      claims.tryClaim("key");
      claims.tryClaimTargets("key", ["album"], [folder]);
      claims.markPending("key", outcome);
      claims.releasePending("key", ended);
    }
    expect(claims.pendingForTarget(folder)).toBe(current);
    expect(claims.pending(folder)).toEqual([["key", current]]);
    expect(claims.targetHeldByOther("sibling", folder)).toBe(true);
    expect(claims.targetHeldByOther("remove", folderTarget("radarr", 1))).toBe(false);
    claims.releasePending("key", current);
    expect(claims.targetHeldByOther("sibling", folder)).toBe(false);
    expect(claims.pendingForTarget(folder)).toBeUndefined();
  });

  it("keeps an importing download's targets until its import is released", () => {
    const claims = createDownloadClaims();
    const importing = started("5");
    claims.tryClaim("one");
    claims.tryClaimTargets("one", ["episode:1"]);
    expect(claims.pendingForTarget("episode:1")).toBeUndefined();
    claims.markPending("one", importing);
    expect(claims.pendingForTarget("episode:1")).toBe(importing);

    expect(claims.targetHeldByOther("two", "episode:1")).toBe(true);
    claims.releasePending("one", importing);
    expect(claims.pendingForTarget("episode:1")).toBeUndefined();
    expect(claims.targetHeldByOther("two", "episode:1")).toBe(false);
  });

  it("refuses a new claim when full and never evicts one", () => {
    const claims = createDownloadClaims(2);
    claims.tryClaim("one");
    claims.tryClaim("two");

    expect(claims.tryClaim("three")).toBe("full");
    expect(claims.tryClaim("one")).toBe("held");
    expect(claims.size).toBe(2);

    claims.release("two");
    expect(claims.tryClaim("three")).toBe("claimed");
  });

  it("bounds each application's claims apart, so one's holds leave another's room", () => {
    const claims = createDownloadClaims(2);
    for (const key of ["lidarr\u0000id:a", "lidarr\u0000id:b"]) {
      claims.tryClaim(key);
      claims.markPending(key, {
        action: "replace",
        application: "lidarr",
        attemptedAt: 0,
        mediaId: 1,
        kind: "album",
        unitIds: [],
      });
    }

    expect(claims.refusal("lidarr\u0000id:a")).toBe("held");
    expect(claims.refusal("lidarr\u0000id:c")).toBe("full");
    expect(claims.refusal("sonarr\u0000id:a")).toBeUndefined();
    expect(claims.size).toBe(2);
    expect(claims.tryClaim("lidarr\u0000id:c")).toBe("full");
    expect(claims.tryClaim("sonarr\u0000id:a")).toBe("claimed");
    expect(claims.tryClaim("radarr\u0000id:a")).toBe("claimed");
  });

  it("is bounded at a thousand downloads by default", () => {
    const claims = createDownloadClaims();
    for (let index = 0; index < maxDownloadClaims; index += 1) {
      expect(claims.tryClaim(`key ${index}`)).toBe("claimed");
    }
    expect(maxDownloadClaims).toBe(1_000);
    expect(claims.tryClaim("one more")).toBe("full");
  });

  it("is held by the workflow state, one map for the whole process", () => {
    const state = createWorkflowState();
    state.downloadClaims.tryClaim("key");

    expect(state.downloadClaims.tryClaim("key")).toBe("held");
    expect(createWorkflowState().downloadClaims.tryClaim("key")).toBe("claimed");
  });
});
