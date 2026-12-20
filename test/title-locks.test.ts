import { describe, expect, it } from "vitest";
import {
  createTitleLocks,
  folderPrefix,
  foldersOverlap,
  parseFolder,
  runWithClaims,
  titleLockKey,
} from "../src/state/title-locks.js";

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

describe("upstream folder prefixes", () => {
  it.each([
    ["/", "/"],
    ["/music/..", "D:/"],
    ["/music/Straße", "/music/STRAẞE"],
    ["/music/İstanbul", "/music/istanbul"],
    ["/music/ı", "/music/I"],
    ["/music/İ\u0323", "/music/i\u0323"],
    ["/music/the artist", "D:/music/The Artist"],
    ["D:\\music\\artist", "/music/artist"],
    ["/music/./old/../artist//", "/MUSIC/ARTIST/"],
    ["/music/ΟΣ", "/MUSIC/οσ"],
    ["/music/ος", "/MUSIC/οσ"],
    ["/music/A\u030A", "/music/Å"],
    ["D:\\music\\old\\..\\artist", "d:/Music/Artist/"],
  ])("compares %s and %s as one folder", (left, right) => {
    const prefix = folderPrefix(left);
    expect(prefix).toMatch(/\/$/u);
    expect(prefix).toBe(folderPrefix(right));
  });

  it.each([
    undefined,
    null,
    {},
    7,
    "",
    "music",
    "/bad\0path",
    "/music/\u0345",
    "/music/\u1fb3\u0323",
    "/music/\u03b1\u0345\u0323",
    "/music/\uffff",
    "/music/art\u200cist",
    "/music/\u034fartist",
    "/music/artist\ufe0f",
    "D:/music/artist\u{e0100}",
    "/music/artist\ud800",
    "/music/artist\u2028",
    "/music/artist\u00a0",
    "D:\\music\\ artist",
    "/\u00a0music/artist",
    "D:/music/NUL.txt",
    "D:/music/com1",
    "/music/../../artist",
    "/../music",
    "/music\\artist",
    "//music/artists/A/..\\B",
    "/music/ARTIST~1",
    "/music/artist. ",
    "D:music",
    "D:/../music",
    "D:/music/ARTIST~1",
    "D:/music/artist. ",
    "D:/music/artist:stream",
    "\\\\?\\D:\\music",
    "\\\\host",
    "\\\\host\\share\\music\\artist",
    "//host/share/music",
    "//host/./music",
    "//host/share/../music",
    "\\\\host\\share\\..\\music",
  ])("cannot prove separation for %j", (value) => {
    expect(folderPrefix(value)).toBeUndefined();
  });
});

describe("upstream folder overlap", () => {
  it.each([
    ["/", "/music", true],
    ["D:/", "d:/music", true],
    ["/music/artist", "/music/artist/sub", true],
    ["/music/artist", "/music/artist2", false],
    ["/music/artist", "C:/music/artist", true],
    ["C:/music/artist", "/music/artist/sub", true],
    ["C:/music/artist", "D:/music/artist", false],
    ["/music/artist", "D:/music/artist2", false],
    ["/music/artist", "\\\\host\\share\\music\\artist", true],
    ["//host/share/music/artist", "/music/artist/sub", true],
    ["/music/artists/A", "//music/artists/A/..\\B", true],
    ["/music/artist", "/music/art\u200cist", true],
    ["D:\\music\\artist", "D:\\music\\ artist", true],
    ["/music/\u1fb3\u0323", "/music/\u03b1\u0323\u03b9", true],
    ["/music/\u03b1\u0345\u0323", "/music/\u03b1\u0323\u03b9", true],
    // Case pairs introduced in Unicode 16 and 17. Older runtimes cannot rule out overlap.
    ["/music/\ua7cb", "/music/\u0264", true],
    ["/music/\u{16ea0}", "/music/\u{16ebb}", true],
    ["/music/artist", null, true],
  ] as const)("compares %s and %s in either order", (a, b, expected) => {
    const left = parseFolder(a);
    const right = parseFolder(b);
    expect(foldersOverlap(left, right)).toBe(expected);
    expect(foldersOverlap(right, left)).toBe(expected);
  });
});
