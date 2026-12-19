import { describe, expect, it } from "vitest";
import { createTitleLocks, runWithClaims, titleLockKey } from "../src/state/title-locks.js";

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

  it("keys one title by one spelling of its id, and an integer id as before", () => {
    const id = "00000000-0000-4000-8000-0000000000ab";
    expect(titleLockKey("artist", `  ${id.toUpperCase()} `)).toBe(`artist:${id}`);
    expect(titleLockKey("movie", 603)).toBe("movie:603");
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
    await new Promise((resolve) => setImmediate(resolve));
    expect(locks.size).toBe(0);
  });

  it("takes the claims an attempt found it lacks once, and then answers what it found", async () => {
    const locks = createTitleLocks();
    const tries: (readonly string[])[] = [];
    const retaken = await runWithClaims(locks, ["artist:a"], async (held) => {
      tries.push(held);
      return held.includes("artist:b") ? { done: true } : { unheld: [...held, "artist:b"] };
    });
    expect(retaken).toEqual({ done: true });
    expect(tries).toEqual([["artist:a"], ["artist:a", "artist:b"]]);

    let count = 0;
    const moved = await runWithClaims(locks, [], async (held) => {
      count += 1;
      return { unheld: [...held, `artist:${count}`] };
    });
    expect(moved).toEqual({ unheld: ["artist:1", "artist:2"] });
    expect(count).toBe(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(locks.size).toBe(0);
  });
});
