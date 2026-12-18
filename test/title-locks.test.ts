import { describe, expect, it } from "vitest";
import { createTitleLocks, titleLockKey } from "../src/state/title-locks.js";

describe("title locks", () => {
  it("runs one title's actions in order, each after the last has settled", async () => {
    const locks = createTitleLocks();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const first = locks.run("movie:1", async () => {
      order.push("first started");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push("first settled");
      return "first";
    });
    const second = locks.run("movie:1", async () => {
      order.push("second started");
      return "second";
    });
    // Another title's action does not wait behind this one.
    await expect(locks.run("movie:2", async () => "other")).resolves.toBe("other");
    expect(order).toEqual(["first started"]);

    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
    expect(order).toEqual(["first started", "first settled", "second started"]);
  });

  it("lets the next action run after one that failed, and keeps nothing once all settle", async () => {
    const locks = createTitleLocks();
    const failed = locks.run("series:1", async () => {
      throw new Error("refused");
    });
    const next = locks.run("series:1", async () => "ran");

    await expect(failed).rejects.toThrow("refused");
    await expect(next).resolves.toBe("ran");
    await Promise.resolve();
    expect(locks.size).toBe(0);
  });

  it("holds several titles at once, and two holders naming them in opposite orders both finish", async () => {
    const locks = createTitleLocks();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const first = locks.runAll(["artist:b", "artist:a"], async () => {
      order.push("first started");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push("first settled");
      return "first";
    });
    const second = locks.runAll(["artist:a", "artist:b"], async () => {
      order.push("second started");
      return "second";
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(["first started"]);
    // A title the first holds is held for a single action too.
    const single = locks.run("artist:b", async () => {
      order.push("single started");
      return "single";
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(["first started"]);

    release();
    await expect(Promise.all([first, second, single])).resolves.toEqual([
      "first",
      "second",
      "single",
    ]);
    expect(order.slice(0, 2)).toEqual(["first started", "first settled"]);
    expect(order).toHaveLength(4);
  });

  it("runs at once when there is nothing to hold, and holds a title named twice once", async () => {
    const locks = createTitleLocks();
    await expect(locks.runAll([], async () => "free")).resolves.toBe("free");
    await expect(locks.runAll(["artist:a", "artist:a"], async () => "once")).resolves.toBe("once");
    await Promise.resolve();
    expect(locks.size).toBe(0);
  });

  it("keys a title by one spelling of its id, and leaves an integer id as it is", () => {
    expect(titleLockKey("artist", " 00000000-0000-4000-8000-00000000000A ")).toBe(
      titleLockKey("artist", "00000000-0000-4000-8000-00000000000a"),
    );
    expect(titleLockKey("artist", "00000000-0000-4000-8000-00000000000A")).toBe(
      "artist:00000000-0000-4000-8000-00000000000a",
    );
    // The key the `media` toolset's removal of a movie or series has always taken.
    expect(titleLockKey("movie", 603)).toBe("movie:603");
  });

  it("holds a title back only while an unsettled request touching it is pending", () => {
    const locks = createTitleLocks();
    const verify = async () => ({ status: "unknown" as const, evidence: "" });
    locks.markUnsettled(
      "apl_one",
      1_000,
      [
        { claims: ["artist:a"], items: [{ reference: "med_1", warnings: [] }], verify },
        { claims: ["artist:b"], items: [{ reference: "med_2", warnings: [] }], verify },
      ],
      true,
    );

    expect(locks.unsettledFor(["artist:a"]).map((entry) => entry.receipt)).toEqual(["apl_one"]);
    expect(locks.unsettledFor(["artist:c"])).toEqual([]);

    const entry = locks.unsettledEntry("apl_one");
    const first = entry?.requests[0];
    if (first !== undefined) {
      first.status = "applied";
    }
    // Artist a's request settled; artist b's has not.
    expect(locks.unsettledFor(["artist:a"])).toEqual([]);
    expect(locks.unsettledFor(["artist:b"]).map((held) => held.receipt)).toEqual(["apl_one"]);

    locks.clearUnsettled("apl_one");
    expect(locks.unsettledFor(["artist:b"])).toEqual([]);
    expect(locks.unsettledEntry("apl_one")).toBeUndefined();
  });
});
