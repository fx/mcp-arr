import { beforeAll, describe, expect, it } from "vitest";
import {
  confirmedAddTitleId,
  type LookupCandidate,
  titleIdOf,
  type UpstreamResource,
} from "../src/adapters/library/changes.js";
import { mediaApplicationProfiles } from "../src/adapters/media-application.js";
import {
  addingParents,
  addTarget,
  createTitleLocks,
  deletionTarget,
  destinationConflict,
  type FileDeletion,
  runWithClaims,
  titleLockKey,
  withTitleWrite,
} from "../src/state/title-locks.js";
import { fixtureBody } from "./support/library.js";

const artistKey = titleLockKey("artist", "a");
const albumKey = titleLockKey("album", "b");
const otherKey = titleLockKey("artist", "c");
const artist = { artistKey, path: "/music/artist" };
const album = { ...artist, albumKey, createsArtist: false };
const sibling = { ...album, albumKey: titleLockKey("album", "d") };
const other = { artistKey: otherKey, path: "/music/artist2" };
const removeArtist = { artistKey, artistId: 17, folder: artist.path };
const removeAlbum = { ...removeArtist, albumKey, albumId: 63, filePaths: ["/music/artist/track"] };

describe("the local artist confirmed by a music add", () => {
  const profile = mediaApplicationProfiles.lidarr;
  let created: UpstreamResource;
  let parent: UpstreamResource;
  let candidate: LookupCandidate;

  beforeAll(async () => {
    // Use the artist nested in the recorded album. Each route was sanitized
    // separately, so the artist list gives the same artist a different MBID.
    const albums = await fixtureBody<
      (UpstreamResource & { artist: UpstreamResource; foreignAlbumId: string; title: string })[]
    >("lidarr", "album");
    const record = albums.find((row) => row.id === 63);
    if (!record) throw new Error("No recorded album 63");
    created = record;
    parent = record.artist;
    candidate = {
      metadataId: record.foreignAlbumId,
      title: record.title,
      resource: { ...record, id: 0, artistId: 5, artist: { ...parent, id: 5 } },
    };
  });

  it("confirms the artist record only for its own metadata id", () => {
    const metadataId = "abcdef01-2345-4678-89ab-cdef01234567";
    const artist = { ...parent, foreignArtistId: ` ${metadataId.toUpperCase()} ` };
    const lookup = { metadataId, title: String(parent.artistName), resource: artist };
    expect(confirmedAddTitleId(profile, artist, lookup)).toBe(17);
    expect(confirmedAddTitleId(profile, parent, lookup)).toBeUndefined();
    expect(confirmedAddTitleId(mediaApplicationProfiles.radarr, artist, lookup)).toBeUndefined();
  });

  it("uses the created album's artistId, never the album id or a stale lookup id", () => {
    const expected = { status: "new", resource: { ...parent, id: 5 } } as const;
    expect(titleIdOf(created, profile)).toBe(17);
    expect(confirmedAddTitleId(profile, created, candidate, expected)).toBe(17);
    const withoutNestedArtist = { ...created, artist: null };
    expect(confirmedAddTitleId(profile, withoutNestedArtist, candidate, expected)).toBe(17);
    expect(
      confirmedAddTitleId(profile, created, candidate, { status: "existing", resource: parent }),
    ).toBe(17);
  });

  it.each([undefined, null, "17", 0, -1, 17.5, 2 ** 53])(
    "cannot confirm an album by the nested artist alone when artistId is %s",
    (artistId) => {
      const reply = { ...created, artistId };
      expect(titleIdOf(reply, profile)).toBeUndefined();
      expect(
        confirmedAddTitleId(profile, reply, candidate, { status: "new", resource: parent }),
      ).toBeUndefined();
    },
  );

  it("requires the local id of an existing parent even when the nested artist is absent", () => {
    const reply = { ...created, artistId: 18, artist: undefined };
    expect(
      confirmedAddTitleId(profile, reply, candidate, { status: "existing", resource: parent }),
    ).toBeUndefined();
  });

  it.each([
    { foreignAlbumId: undefined },
    { foreignAlbumId: "00000000-0000-4000-8000-000000000005" },
    { artist: [] },
    { artist: "17" },
    { artist: { id: 18 } },
    { artist: { foreignArtistId: "00000000-0000-4000-8000-000000000006" } },
    { artist: { foreignArtistId: 17 } },
  ])("refuses a mismatched or malformed identity in the album reply %j", (fields) => {
    const reply = { ...created, ...fields };
    expect(
      confirmedAddTitleId(profile, reply, candidate, { status: "new", resource: parent }),
    ).toBeUndefined();
  });
});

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
    [
      "a current path under a shared root",
      { ...album, ...other, artistId: 18, root: "/music" },
      undefined,
    ],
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
    const deletion = deletionTarget({ ...removeArtist, folder: null });
    expect(destinationConflict(deletion, addTarget(other))).toBe("folder");
  });
});

describe("music write reservations", () => {
  it.each([
    ["a new artist", removeArtist, other],
    ["a new album in a separate folder", removeArtist, { ...album, ...other, artistId: 18 }],
    ["an album under a new artist", removeAlbum, { ...sibling, ...other, createsArtist: true }],
    ["an album under an existing artist", removeAlbum, { ...sibling, ...other, artistId: 18 }],
    ["a sibling", removeAlbum, sibling],
  ] as const)(
    "allows %s after deletion dispatch but guards a pending or lost create",
    async (_, deletion, destination) => {
      const locks = createTitleLocks();
      // A deletion already sent could not have observed a record created later.
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(deletion)).toBe(true);
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(destination)).toBeUndefined();
        });
      });
      // In the other order the new record could already have changed its
      // metadata, parent and folder while the create reply is still missing.
      await withTitleWrite(locks, async (remove) => {
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(destination)).toBeUndefined();
          remove.beginDeletionRead();
          expect(remove.reserveDeletion(deletion)).toBe(false);
        });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(deletion)).toBe(false);
      });
      await withTitleWrite(locks, async (later) => {
        later.beginDeletionRead();
        expect(later.reserveDeletion(deletion)).toBe(true);
      });
    },
  );

  it.each([undefined, 0, -1, 63.5, Number.MAX_SAFE_INTEGER + 1])(
    "does not exempt an unconfirmed album id (%s) after a fresh read",
    async (id) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd({ ...sibling, artistId: 17 })).toBeUndefined();
          add.confirmAdd(17, id);
        });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
        expect(
          remove.reserveDeletion({
            ...removeAlbum,
            artistKey: otherKey,
            artistId: 18,
            folder: other.path,
          }),
        ).toBe(false);
      });
    },
  );

  it.each([
    [artist, true],
    [album, false],
  ] as const)(
    "matches a confirmed local artist even after a rename and move (%j)",
    async (destination, canDeleteAnotherArtist) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(destination)).toBeUndefined();
          add.confirmAdd(17, "albumKey" in destination ? 63 : undefined);
        });
        const moved = { ...removeArtist, artistKey: otherKey, folder: other.path };
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(moved)).toBe(false);
        expect(remove.reserveDeletion({ ...moved, artistId: 18 })).toBe(canDeleteAnotherArtist);
      });
    },
  );

  it.each([0, -1, 17.5, Number.MAX_SAFE_INTEGER + 1])(
    "never treats an invalid local id as a new record (%s)",
    async (invalid) => {
      await withTitleWrite(createTitleLocks(), async (write) => {
        write.beginDeletionRead();
        expect(write.reserveDeletion({ ...removeArtist, artistId: invalid })).toBe(false);
        expect(write.reserveDeletion({ ...removeAlbum, albumId: invalid })).toBe(false);
        expect(write.reserveAdd({ ...album, artistId: invalid })).toBe("folder");
        expect(write.reserveAdd({ ...album, albumId: invalid })).toBe("files");
      });
    },
  );

  it.each([
    [18, 63],
    [17, 64],
  ])(
    "cannot confirm a different artist or album from the one reserved (%i, %i)",
    async (artistId, albumId) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd({ ...album, artistId: 17, albumId: 63 })).toBeUndefined();
          add.confirmAdd(artistId, albumId);
        });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion({ ...removeArtist, artistId })).toBe(false);
        expect(remove.reserveDeletion({ ...removeAlbum, artistId, albumId })).toBe(false);
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
      });
    },
  );

  const monitored = { ...album, artistId: 17, albumId: 63 };
  const reassigned = { ...removeAlbum, albumKey: sibling.albumKey };
  const moved = { ...removeArtist, artistKey: otherKey, folder: other.path };

  it.each([
    ["repeated album mismatch", monitored, [17, 64], [17, 64], reassigned],
    ["repeated artist mismatch", monitored, [18, 63], [18, 63], moved],
    ["corrected mismatch", monitored, [17, 64], [17, 63], removeAlbum],
    ["missing artist", album, [undefined, 63], [17, 63], removeAlbum],
    ["missing album", album, [17, undefined], [17, 63], removeAlbum],
    ["cancel after mismatch", monitored, [17, 64], undefined, reassigned],
    ["cancel after missing artist", album, [undefined, 63], undefined, removeAlbum],
    ["cancel after missing album", album, [17, undefined], undefined, removeAlbum],
  ] as const)(
    "cannot replace or cancel an uncertain first reply (%s)",
    async (_, destination, first, second, deletion) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(destination)).toBeUndefined();
          add.confirmAdd(first[0], first[1]);
          if (second) add.confirmAdd(second[0], second[1]);
          else add.cancelAdd();
          remove.beginDeletionRead();
          expect(remove.reserveDeletion(deletion)).toBe(false);
          expect(add.reserveAdd(other)).toBe("folder");
        });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(deletion)).toBe(false);
      });
    },
  );

  it("keeps a partial reply's known album id after a second partial reply", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd(album)).toBeUndefined();
        add.confirmAdd(undefined, 63);
        add.confirmAdd(undefined, 64);
      });
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(reassigned)).toBe(false);
      expect(remove.reserveDeletion({ ...reassigned, albumId: 64 })).toBe(true);
    });
  });

  it("allows a disjoint deletion after the local ids are known or the create is refused", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd({ ...sibling, ...other })).toBeUndefined();
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        add.confirmAdd(18, 64);
        expect(remove.reserveDeletion(removeAlbum)).toBe(true);
      });
    });
    await withTitleWrite(locks, async (remove) => {
      remove.beginDeletionRead();
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd(other)).toBeUndefined();
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
        add.cancelAdd();
        expect(remove.reserveDeletion(removeArtist)).toBe(true);
      });
    });
  });

  it.each([
    ["the same album", removeAlbum, album, "files"],
    [
      "the same local album after reassignment",
      removeAlbum,
      { ...sibling, ...other, albumId: 63 },
      "files",
    ],
    ["the same metadata under another local id", removeAlbum, { ...album, albumId: 64 }, "files"],
    ["a different local album", removeAlbum, { ...sibling, albumId: 64 }, undefined],
    ["its parent", removeAlbum, artist, "files"],
    ["an album in a shared folder", removeArtist, { ...album, artistKey: otherKey }, "folder"],
    [
      "the same local artist after a move",
      removeArtist,
      { ...album, ...other, artistId: 17 },
      "folder",
    ],
    ["an existing artist with an unknown id", removeArtist, { ...album, ...other }, "folder"],
    [
      "an existing album whose last known artist and folder are disjoint",
      removeArtist,
      { ...album, ...other, artistId: 18, albumId: 64 },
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

  const removeOtherArtist = { artistKey: otherKey, artistId: 18, folder: other.path };

  it.each([monitored, { ...album, artistId: 17 }, { ...album, createsArtist: true }])(
    "protects both the original artist and a possible new one throughout the album add (%j)",
    async (destination) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(destination)).toBeUndefined();
          add.confirmAdd(17, 63);
          expect(remove.reserveDeletion(removeArtist)).toBe(false);
          expect(remove.reserveDeletion(removeOtherArtist)).toBe(false);
          // Album 63 could have moved to artist 18 with its tracks still
          // under artist 17. Reading either artist cannot locate the tracks.
          remove.beginDeletionRead();
          expect(remove.reserveDeletion(removeArtist)).toBe(false);
          expect(remove.reserveDeletion(removeOtherArtist)).toBe(false);
        });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeOtherArtist)).toBe(false);
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
      });
      await withTitleWrite(locks, async (later) => {
        later.beginDeletionRead();
        expect(later.reserveDeletion(removeArtist)).toBe(true);
        expect(later.reserveDeletion(removeOtherArtist)).toBe(true);
      });
    },
  );

  it("distinguishes monitoring from creating an album after a different artist deletion", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeOtherArtist)).toBe(true);
      });
      expect(add.reserveAdd(monitored)).toBe("folder");
      expect(add.reserveAdd({ ...album, artistId: 17 })).toBeUndefined();
    });
  });

  it("keeps local record deletions scoped to overlapping calls and bounds a long import's history", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (importing) => {
      await withTitleWrite(locks, async (remove) => {
        remove.noteRecordDeletion("album:64");
        expect(importing.overlapsRecordDeletion("artist:17", "album:64")).toBe(true);
      });
      expect(importing.overlapsRecordDeletion("artist:17", "album:64")).toBe(true);
      expect(importing.overlapsRecordDeletion("artist:17", "album:63")).toBe(false);
      await withTitleWrite(locks, async (later) => {
        expect(later.overlapsRecordDeletion("artist:17", "album:64")).toBe(false);
      });
      for (let id = 100; id < 200; id++) {
        await withTitleWrite(locks, async (remove) => {
          remove.noteRecordDeletion(`artist:${id}`);
        });
      }
      expect(importing.overlapsRecordDeletion("artist:17", "album:63")).toBe(true);
      expect(importing.overlapsFileDeletion()).toBe(false);
    });
    await withTitleWrite(locks, async (later) => {
      expect(later.overlapsRecordDeletion("artist:17", "album:64")).toBe(false);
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
    ["artist", artist, true],
    ["album", { ...sibling, createsArtist: true }, false],
  ] as const)(
    "invalidates a deletion read when an %s add creates its artist during validation",
    async (_, destination, allowedAfterRetry) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        remove.beginDeletionRead();
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(destination)).toBeUndefined();
          add.confirmAdd(17, "albumKey" in destination ? 64 : undefined);
        });
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        // Only a direct artist create can be accounted for by a fresh read.
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeAlbum)).toBe(allowedAfterRetry);
      });
    },
  );

  it.each([
    [63, albumKey, false],
    [64, albumKey, false],
    [63, sibling.albumKey, false],
    [64, sibling.albumKey, true],
  ] as const)(
    "requires both album ids to differ even after a fresh read (%i, %s)",
    async (albumId, key, allowed) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(album)).toBeUndefined();
          add.confirmAdd(17, 63);
        });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion({ ...removeAlbum, albumId, albumKey: key })).toBe(allowed);
      });
    },
  );

  it("retains the local album id even when its create reply cannot confirm the parent", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd({ ...sibling, ...other })).toBeUndefined();
        add.confirmAdd(undefined, 63);
      });
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(removeAlbum)).toBe(false);
    });
  });

  it("keeps an album reserved through confirmation and fresh reads while the add is open", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      expect(add.reserveAdd(album)).toBeUndefined();
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        add.confirmAdd(17, 63);
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        remove.beginDeletionRead();
        add.confirmAdd(17, 63);
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
      });
    });
  });

  it("protects an album when deletion begins after confirmation but before the add returns", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      expect(add.reserveAdd(album)).toBeUndefined();
      add.confirmAdd(17, 63);
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        expect(
          remove.reserveDeletion({ ...removeAlbum, albumId: 64, albumKey: sibling.albumKey }),
        ).toBe(true);
      });
    });
  });

  it("keeps a read begun after confirmation valid when the add finishes", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd(artist)).toBeUndefined();
        add.confirmAdd(17);
        remove.beginDeletionRead();
      });
      expect(remove.reserveDeletion(removeArtist)).toBe(true);
    });
  });

  it("keeps other artists' overlapping destinations before and across deletion reads", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd({ ...other, path: "/music" })).toBeUndefined();
        add.confirmAdd(18);
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
      });
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(removeAlbum)).toBe(false);
      expect(remove.reserveDeletion({ ...removeArtist, folder: "/separate" })).toBe(true);
    });
    await withTitleWrite(locks, async (later) => {
      later.beginDeletionRead();
      expect(later.reserveDeletion(removeArtist)).toBe(true);
    });
  });

  it("checks another artist already accepted when the deletion starts", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      expect(add.reserveAdd({ ...other, path: "/music" })).toBeUndefined();
      add.confirmAdd(18);
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
        expect(
          remove.reserveDeletion({ artistKey: otherKey, artistId: 18, folder: "/music" }),
        ).toBe(true);
      });
    });
  });

  it.each([undefined, 0, -1, 17.5, 18])(
    "does not exempt a different or unconfirmed local artist (%s)",
    async (artistId) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        await withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd(artist)).toBeUndefined();
          add.confirmAdd(artistId);
        });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        expect(
          remove.reserveDeletion({ artistKey: otherKey, artistId: 19, folder: other.path }),
        ).toBe(artistId === 18);
      });
    },
  );

  it("keeps a completed deletion across a claim retry for a changed parent", async () => {
    const locks = createTitleLocks();
    const result = await withTitleWrite(locks, (add) =>
      runWithClaims(locks, [artistKey], async (held) => {
        if (!held.includes(otherKey)) {
          await withTitleWrite(locks, async (remove) => {
            remove.beginDeletionRead();
            expect(remove.reserveDeletion(removeAlbum)).toBe(true);
          });
          return { unheld: [...held, otherKey] };
        }
        return { conflict: add.reserveAdd({ ...album, ...other }) };
      }),
    );
    expect(result).toEqual({ conflict: "files" });
  });

  it.each(["throw", "return"])(
    "keeps an uncertain add from before the first deletion read through retries (%s)",
    async (outcome) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        const pending = withTitleWrite(locks, async (add) => {
          expect(add.reserveAdd({ ...album, artistId: 17, albumId: 63 })).toBeUndefined();
          if (outcome === "throw") throw new Error("lost");
          return { ok: false };
        });
        if (outcome === "throw") await expect(pending).rejects.toThrow("lost");
        else await expect(pending).resolves.toEqual({ ok: false });
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeAlbum)).toBe(false);
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
        expect(
          remove.reserveDeletion({ artistKey: otherKey, artistId: 18, folder: other.path }),
        ).toBe(false);
      });
      await withTitleWrite(locks, async (retry) => {
        retry.beginDeletionRead();
        expect(retry.reserveDeletion(removeAlbum)).toBe(true);
      });
    },
  );

  it("keeps an uncertain add during validation across a change of parent claim", async () => {
    const locks = createTitleLocks();
    const result = await withTitleWrite(locks, (remove) =>
      runWithClaims(locks, [artistKey], async (held) => {
        remove.beginDeletionRead();
        if (!held.includes(otherKey)) {
          await withTitleWrite(locks, async (add) => {
            expect(add.reserveAdd({ ...album, ...other })).toBeUndefined();
          });
          expect(remove.reserveDeletion(removeAlbum)).toBe(false);
          return { unheld: [...held, otherKey] };
        }
        return { allowed: remove.reserveDeletion({ ...removeAlbum, artistKey: otherKey }) };
      }),
    );
    expect(result).toEqual({ allowed: false });
  });

  it("keeps an earlier add for the overlapping call alone, even while that call is open", async () => {
    const locks = createTitleLocks();
    const pending = withTitleWrite(locks, async (add) => {
      expect(add.reserveAdd(artist)).toBeUndefined();
      expect(add.reserveAdd(other)).toBe("folder");
    });
    await withTitleWrite(locks, async (remove) => {
      await pending;
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(removeArtist)).toBe(false);
      await withTitleWrite(locks, async (later) => {
        later.beginDeletionRead();
        expect(later.reserveDeletion(removeArtist)).toBe(true);
      });
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(removeArtist)).toBe(false);
    });
  });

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
        const rejected: FileDeletion = { artistKey: otherKey, artistId: 18, folder: other.path };
        expect(remove.reserveDeletion(removeAlbum)).toBe(true);
        expect(remove.reserveDeletion(rejected)).toBe(true);
        remove.cancelDeletion(rejected);
        expect(add.overlapsFileDeletion(otherKey)).toBe(false);
      });
      expect(add.overlapsFileDeletion(albumKey)).toBe(true);
      expect(add.reserveAdd(other)).toBeUndefined();
    });
  });

  it("refuses an oversized deletion batch without evicting the first reservation", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (remove) => {
      remove.beginDeletionRead();
      expect(remove.reserveDeletion(removeArtist)).toBe(true);
      expect(remove.reserveDeletion(removeArtist)).toBe(false);
      for (let id = 0; id < 100; id += 1) {
        if (
          !remove.reserveDeletion({
            artistKey: titleLockKey("artist", id),
            artistId: id + 1,
            folder: "/other",
          })
        )
          break;
      }
      expect(remove.reserveDeletion(removeAlbum)).toBe(false);
      await withTitleWrite(locks, async (add) => {
        expect(add.reserveAdd(artist)).toBe("folder");
      });
    });
  });

  it("refuses an add after too many completed deletions until a fresh call", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (add) => {
      for (let id = 0; id < 100; id += 1) {
        await withTitleWrite(locks, async (remove) => {
          remove.beginDeletionRead();
          expect(
            remove.reserveDeletion({
              artistKey: titleLockKey("artist", id),
              artistId: id + 1,
              folder: "/other",
            }),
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

  it.each([true, false])(
    "fails closed on a full add history (confirmed: %s)",
    async (confirmed) => {
      const locks = createTitleLocks();
      await withTitleWrite(locks, async (remove) => {
        remove.beginDeletionRead();
        for (let id = 0; id < 100; id += 1) {
          await withTitleWrite(locks, async (add) => {
            expect(
              add.reserveAdd({ artistKey: titleLockKey("artist", id), path: "/other" }),
            ).toBeUndefined();
            if (confirmed) add.confirmAdd(17);
          });
        }
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
        remove.beginDeletionRead();
        expect(remove.reserveDeletion(removeArtist)).toBe(false);
      });
    },
  );

  it("refuses a partial list of parent claims when too many parents overlap", async () => {
    const locks = createTitleLocks();
    await withTitleWrite(locks, async (first) => {
      for (let id = 0; id < 40; id += 1) first.rememberParent(albumKey, String(id));
      await withTitleWrite(locks, async (second) => {
        for (let id = 40; id < 80; id += 1) second.rememberParent(albumKey, String(id));
        expect(addingParents(locks, "album", "b")).toBeUndefined();
      });
      expect(addingParents(locks, "album", "b")).toHaveLength(40);
      for (let id = 40; id < 100; id += 1) first.rememberParent(albumKey, String(id));
      expect(addingParents(locks, "album", "b")).toBeUndefined();
      expect(first.reserveAdd(album)).toBe("folder");
    });
    expect(addingParents(locks, "album", "b")).toEqual([]);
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
