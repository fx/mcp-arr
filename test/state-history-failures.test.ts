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

    expect(failures.heldBy(grab)).toBe("lost");
    expect(failures.heldBy(sibling)).toBeUndefined();

    failures.claim(sibling);
    expect(failures.heldBy(grab)).toBe("lost");
    failures.settle(sibling, false);
    expect(failures.heldBy(recordOnly)).toBe("lost");
  });
});
