import { describe, expect, it } from "vitest";
import {
  addTarget,
  deletionTarget,
  destinationConflict,
  titleLockKey,
} from "../src/state/title-locks.js";

const artistKey = titleLockKey("artist", "a");
const albumKey = titleLockKey("album", "b");
const otherKey = titleLockKey("artist", "c");
const artist = { artistKey, path: "/music/artist" };
const album = { ...artist, albumKey, createsArtist: false };
const sibling = { ...album, albumKey: titleLockKey("album", "d") };
const other = { artistKey: otherKey, path: "/music/artist2" };
const removeArtist = { artistKey, folder: artist.path };
const removeAlbum = { ...removeArtist, albumKey, filePaths: ["/music/artist/track"] };

describe("music write destinations", () => {
  it.each([
    ["the same album", album, "files"],
    ["the same album under another artist", { ...album, ...other }, "files"],
    [
      "the same album creating another artist",
      { ...album, ...other, createsArtist: true },
      "files",
    ],
    ["its artist in a new folder", { ...artist, path: "/new" }, "files"],
    ["a sibling under its existing artist", sibling, undefined],
    ["a sibling creating its artist", { ...sibling, createsArtist: true, path: "/new" }, "files"],
    ["another existing artist in the same folder", { ...sibling, artistKey: otherKey }, undefined],
    [
      "another artist created in the same folder",
      { ...sibling, artistKey: otherKey, createsArtist: true },
      "files",
    ],
    [
      "another artist created in a separate folder",
      { ...sibling, ...other, createsArtist: true },
      undefined,
    ],
    ["a new artist with a shared root", { ...other, path: null, root: "/music" }, "files"],
    ["a separate artist", other, undefined],
  ] as const)("compares album file deletion with adding %s", (_, add, reason) => {
    expect(destinationConflict(deletionTarget(removeAlbum), addTarget(add))).toBe(reason);
  });

  it.each([
    { ...removeAlbum, filePaths: ["/music/artist/first", "/music/artist2/last"] },
    { ...removeAlbum, filePaths: ["D:/music/artist/track"] },
    { ...removeAlbum, filePaths: [null] },
    { ...removeAlbum, filePaths: [] },
    { ...removeAlbum, folder: null },
  ])("requires evidence that every track is inside the current artist folder for %j", (input) => {
    const deletion = deletionTarget(input);
    expect(destinationConflict(deletion, addTarget(other))).toBe("files");
    expect(destinationConflict(deletion, addTarget(sibling))).toBeUndefined();
  });

  it.each([
    ["the same artist", { ...artist, path: "/new" }, "folder"],
    ["an album of the same artist", album, "folder"],
    ["another artist in the same folder", { ...other, path: artist.path }, "folder"],
    ["another artist in a subfolder", { ...other, path: "/music/artist/sub" }, "folder"],
    ["another artist in a sibling folder", other, undefined],
    ["an unknown destination", { ...other, path: null }, "folder"],
    ["a current path under a shared root", { ...album, ...other, root: "/music" }, undefined],
    ["a generated folder under a shared root", { ...other, path: "", root: "/music" }, "folder"],
    [
      "a generated folder under a separate root",
      { ...other, path: undefined, root: "/new" },
      undefined,
    ],
    [
      "an existing artist with a missing path",
      { ...album, artistKey: otherKey, path: null, root: "/new" },
      "folder",
    ],
    [
      "an existing artist with a current path",
      { ...album, artistKey: otherKey, root: "/new" },
      "folder",
    ],
    [
      "an album creating its artist",
      { ...album, artistKey: otherKey, createsArtist: true, path: null, root: "/new" },
      undefined,
    ],
    ["a malformed path", { ...other, path: 7, root: "/new" }, "folder"],
  ] as const)("compares artist folder deletion with adding %s", (_, add, reason) => {
    expect(destinationConflict(deletionTarget(removeArtist), addTarget(add))).toBe(reason);
  });

  it("cannot rule out overlap with an unknown deleted folder", () => {
    const deletion = deletionTarget({ artistKey, folder: null });
    expect(destinationConflict(deletion, addTarget(other))).toBe("folder");
  });
});
