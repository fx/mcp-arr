import { describe, expect, it } from "vitest";
import {
  addingParents,
  createTitleLocks,
  type FileDeletion,
  folderPrefix,
  titleLockKey,
  withTitleWrite,
} from "../src/state/title-locks.js";

const artistKey = titleLockKey("artist", "a");
const albumKey = titleLockKey("album", "b");
const otherKey = titleLockKey("artist", "c");
const artist = { artistKey, path: "/music/artist" };
const album = { ...artist, albumKey, createsArtist: false };
const sibling = { ...album, albumKey: titleLockKey("album", "d") };
const other = { artistKey: otherKey, path: "/music/artist2" };
const removeAlbum = {
  artistKey,
  albumKey,
  folder: artist.path,
  filePaths: ["/music/artist/track"],
};
const removeArtist = { artistKey, folder: artist.path };

describe("music write destinations", () => {
  it.each([
    ["the deleted album", removeAlbum, album, "files"],
    ["the deleted album under another artist", removeAlbum, { ...album, ...other }, "files"],
    [
      "the deleted album creating another artist",
      removeAlbum,
      { ...album, ...other, createsArtist: true },
      "files",
    ],
    ["its parent artist even in a new folder", removeAlbum, { ...artist, path: "/new" }, "files"],
    ["a different album under its existing artist", removeAlbum, sibling, undefined],
    [
      "a different album creating the same artist in a new folder",
      removeAlbum,
      { ...sibling, createsArtist: true, path: "/new" },
      "files",
    ],
    [
      "a different album creating another artist in the same folder",
      removeAlbum,
      { ...sibling, createsArtist: true, artistKey: otherKey },
      "files",
    ],
    [
      "a different album creating another artist in a separate folder",
      removeAlbum,
      { ...sibling, ...other, createsArtist: true },
      undefined,
    ],
    ["a different artist", removeAlbum, other, undefined],
    [
      "a new parent using an album's old track location",
      { ...removeAlbum, filePaths: ["/music/artist/first", "/music/artist2/last"] },
      other,
      "files",
    ],
    [
      "a new parent when a track's drive cannot be verified",
      { ...removeAlbum, filePaths: ["D:/music/artist/track"] },
      other,
      "files",
    ],
    [
      "a new parent when a track location is unknown",
      { ...removeAlbum, filePaths: [null] },
      other,
      "files",
    ],
    [
      "a different album when a track location is unknown",
      { ...removeAlbum, filePaths: [null] },
      sibling,
      undefined,
    ],
    [
      "a new parent without observed track locations",
      { ...removeAlbum, filePaths: [] },
      other,
      "files",
    ],
    [
      "a new parent in the deleted album's folder",
      removeAlbum,
      { ...other, path: artist.path },
      "files",
    ],
    [
      "a new parent in a generated folder",
      removeAlbum,
      { ...other, path: null, root: "/music" },
      "files",
    ],
    ["a new parent with unknown album location", { ...removeAlbum, folder: null }, other, "files"],
    [
      "a different album under another existing parent in the same folder",
      removeAlbum,
      { ...sibling, artistKey: otherKey },
      undefined,
    ],
    ["the deleted artist", removeArtist, { ...artist, path: "/new" }, "folder"],
    ["an album of the deleted artist", removeArtist, album, "folder"],
    ["another artist in the same folder", removeArtist, { ...other, path: artist.path }, "folder"],
    [
      "another artist in a subfolder",
      removeArtist,
      { ...other, path: "/music/artist/sub" },
      "folder",
    ],
    ["another artist in a sibling folder", removeArtist, other, undefined],
    [
      "a UNC path against a path with an omitted share",
      removeArtist,
      { ...other, path: "\\\\host\\share\\music\\artist" },
      "folder",
    ],
    [
      "a forward-slash UNC path against a path with an omitted share",
      { artistKey, folder: "//host/share/music/artist" },
      { ...other, path: "/music/artist/sub" },
      "folder",
    ],
    [
      "a POSIX backslash in a double-slash path",
      { artistKey, folder: "/music/artists/A" },
      { ...other, path: "//music/artists/A/..\\B" },
      "folder",
    ],
    [
      "a drive omitted by the deletion",
      removeArtist,
      { ...other, path: "C:/music/artist" },
      "folder",
    ],
    [
      "a drive omitted by the add",
      { artistKey, folder: "C:/music/artist" },
      { ...other, path: "/music/artist/sub" },
      "folder",
    ],
    [
      "the same path on separate known drives",
      { artistKey, folder: "C:/music/artist" },
      { ...other, path: "D:/music/artist" },
      undefined,
    ],
    [
      "a different path with an omitted drive",
      removeArtist,
      { ...other, path: "D:/music/artist2" },
      undefined,
    ],
    ["an unknown destination", removeArtist, { ...other, path: null }, "folder"],
    ["an unknown deleted folder", { artistKey, folder: null }, other, "folder"],
    [
      "a generated folder under a shared root",
      removeArtist,
      { artistKey: otherKey, path: "", root: "/music" },
      "folder",
    ],
    [
      "a generated folder under a separate root",
      removeArtist,
      { artistKey: otherKey, path: undefined, root: "/new" },
      undefined,
    ],
    [
      "a malformed path with a separate root",
      removeArtist,
      { artistKey: otherKey, path: 7, root: "/new" },
      "folder",
    ],
  ] as const)("checks %s in either dispatch order", async (_, deletion, destination, reason) => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(deletion)).toBe(true);
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd(destination)).toBe(reason);
      });
    });
    await withTitleWrite(locks, async (add) => {
      expect(add.reserveAdd(destination)).toBeUndefined();
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(deletion)).toBe(reason === undefined);
      });
    });
  });

  it("checks deletions that settled during an add's lookup, including a lost response", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      expect(add.overlapsFileDeletion(albumKey)).toBe(false);
      await expect(
        withTitleWrite(locks, async (remove) => {
          remove.beginDeletionRead();
          expect(remove.reserveDeletion(removeAlbum)).toBe(true);
          expect(add.overlapsFileDeletion(albumKey)).toBe(true);
          throw new Error("lost");
        }),
      ).rejects.toThrow("lost");
      expect(add.overlapsFileDeletion(albumKey)).toBe(true);
      expect(add.overlapsFileDeletion(artistKey)).toBe(false);
      expect(add.reserveAdd(artist)).toBe("files");
    });
    await withTitleWrite(locks, async (retry) => {
      expect(retry.overlapsFileDeletion(albumKey)).toBe(false);
      expect(retry.reserveAdd(artist)).toBeUndefined();
    });
  });

  it.each([
    ["artist", artist],
    ["album", { ...sibling, createsArtist: true }],
  ] as const)(
    "invalidates a deletion read when an %s add creates its artist during validation",
    async (_, destination) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        remove.beginDeletionRead();
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(destination)).toBeUndefined();
        });
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        // After retaking claims, a fresh read sees what the add left.
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeAlbum)).toBe(true);
      });
    },
  );

  it("releases a refused add without invalidating the deletion read", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      remove.beginDeletionRead();
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd(artist)).toBeUndefined();
        add.cancelAdd();
      });
      expect(remove.reserveDeletion(removeArtist)).toBe(true);
    });
  });

  it("cancels only the refused deletion in a batch", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        const rejected: FileDeletion = { artistKey: otherKey, folder: other.path };
        expect(remove.reserveDeletion(removeAlbum)).toBe(true);
        expect(remove.reserveDeletion(rejected)).toBe(true);
        remove.cancelDeletion(rejected);
        expect(add.overlapsFileDeletion(otherKey)).toBe(false);
      });
      expect(add.overlapsFileDeletion(albumKey)).toBe(true);
      expect(add.reserveAdd(other)).toBeUndefined();
    });
  });

  it("refuses an add after too many completed deletions until a fresh call", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      for (let id = 0; id < 100; id += 1) {
        await withTitleWrite(locks, async (remove) => {
          remove.beginDeletionRead();
          expect(
            remove.reserveDeletion({ artistKey: titleLockKey("artist", id), folder: "/other" }),
          ).toBe(true);
        });
      }
      expect(add.overlapsFileDeletion(artistKey)).toBe(true);
      expect(add.reserveAdd(artist)).toBe("folder");
    });
    await withTitleWrite(locks, async (retry) => {
      expect(retry.overlapsFileDeletion(artistKey)).toBe(false);
      expect(retry.reserveAdd(artist)).toBeUndefined();
    });
  });

  it("refuses a deletion after too many completed adds until a fresh read", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      remove.beginDeletionRead();
      for (let id = 0; id < 100; id += 1) {
        await withTitleWrite(locks, async (add) => {
          expect(
            add.reserveAdd({ artistKey: titleLockKey("artist", id), path: "/other" }),
          ).toBeUndefined();
        });
      }
      expect(remove.reserveDeletion(removeArtist)).toBe(false);
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(removeArtist)).toBe(true);
    });
  });

  it("publishes canonical parent hints only for the active add and its own locks", async () => {
    const locks = createTitleLocks();
    const independent = createTitleLocks();
    await expect(
      withTitleWrite(locks, async (add) => {
        add.rememberParent(albumKey, " A ");
        add.rememberParent(albumKey, "a");
        add.rememberParent(albumKey, "c");
        expect(addingParents(locks, "album", " B ")).toEqual(["a", "c"]);
        expect(addingParents(locks, "album", "d")).toEqual([]);
        expect(addingParents(independent, "album", "b")).toEqual([]);
        expect(add.reserveAdd(album)).toBeUndefined();
        expect(JSON.stringify(add)).toBe("{}");
        await withTitleWrite(independent, async (remove) => {
          remove.beginDeletionRead();
          expect(remove.reserveDeletion(removeArtist)).toBe(true);
        });
        throw new Error("lost");
      }),
    ).rejects.toThrow("lost");
    expect(addingParents(locks, "album", "b")).toEqual([]);
    await withTitleWrite(locks, async (remove) => {
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(removeArtist)).toBe(true);
    });
  });
});

describe("upstream folder prefixes", () => {
  it.each([
    ["/", "/"],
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
