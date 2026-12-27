import { describe, expect, it } from "vitest";
import { createHistoryFailures } from "../src/state/history-failures.js";

const grab = { application: "sonarr", historyRecordId: 1, downloadIdentity: "a" } as const;
const sibling = { ...grab, historyRecordId: 2 };
const recordOnly = { application: "sonarr", historyRecordId: 1 } as const;
const others = [
  { ...grab, historyRecordId: 2, downloadIdentity: "b" },
  { ...grab, application: "radarr" },
  { application: "sonarr", historyRecordId: 2 },
] as const;

describe("the grabs being marked failed", () => {
  it("holds a grab, by its record or its download, while it is sent", () => {
    const failures = createHistoryFailures();
    expect(failures.heldBy(grab)).toBeUndefined();

    failures.claim(grab);

    for (const same of [grab, sibling, recordOnly]) {
      expect(failures.heldBy(same)).toBe("in_flight");
    }
    for (const other of others) {
      expect(failures.heldBy(other)).toBeUndefined();
    }

    failures.settle(grab, false);
    expect(failures.heldBy(grab)).toBeUndefined();
  });

  it("keeps holding it once its answer was lost, whatever is sent beside it", () => {
    const failures = createHistoryFailures();
    failures.claim(recordOnly);
    failures.settle(recordOnly, true);

    expect(failures.heldBy(recordOnly)).toBe("lost");
    expect(failures.heldBy(sibling)).toBeUndefined();

    failures.claim(sibling);
    expect(failures.heldBy(grab)).toBe("lost");
    failures.settle(sibling, false);
    expect(failures.heldBy(recordOnly)).toBe("lost");
  });

  it("holds the download too once a held record is asked for with it", () => {
    const failures = createHistoryFailures();
    failures.claim(recordOnly);
    expect(failures.heldBy(sibling)).toBeUndefined();

    expect(failures.heldBy(grab)).toBe("in_flight");
    expect(failures.heldBy(sibling)).toBe("in_flight");
    failures.settle(recordOnly, false);
    expect(failures.heldBy(sibling)).toBeUndefined();

    failures.claim(recordOnly);
    failures.heldBy(grab);
    failures.settle(recordOnly, true);
    expect(failures.heldBy(sibling)).toBe("lost");
  });

  it("holds the download of a lost record once it is known", () => {
    const failures = createHistoryFailures();
    failures.settle(recordOnly, true);
    expect(failures.heldBy(sibling)).toBeUndefined();

    expect(failures.heldBy(grab)).toBe("lost");
    expect(failures.heldBy(sibling)).toBe("lost");
  });
});
