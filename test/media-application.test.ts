import { describe, expect, it } from "vitest";
import { profileFor } from "../src/adapters/activity/media.js";
import {
  lookupApplications,
  recordApplications,
  recordRoutes,
} from "../src/adapters/library/changes.js";
import {
  fileApplications,
  fileParentKinds,
  fileResourcePath,
} from "../src/adapters/library/files.js";
import {
  isMediaFileKind,
  isMediaLookupKind,
  mediaFileKinds,
  mediaKinds,
  mediaLookupKinds,
  mediaRecordKinds,
} from "../src/adapters/library/model.js";
import {
  episodesOf,
  kindFacts,
  kindOwners,
  kindsOf,
  manualImportCommandName,
  mediaApplicationProfiles,
  modelsSeasons,
  perMediaApplication,
} from "../src/adapters/media-application.js";
import { mediaApplicationIds } from "../src/applications.js";

/**
 * The profile table describes each declared media application once, and the
 * facts it states agree with the kind tables the library adapters already key
 * by record, file, and lookup kind — so the profile an adapter reads for an
 * application and the application a kind belongs to can never name two
 * different things.
 */
describe("mediaApplicationProfiles", () => {
  it("describes exactly the declared set, each profile under its own application", () => {
    expect(Object.keys(mediaApplicationProfiles)).toEqual([...mediaApplicationIds]);
    for (const application of mediaApplicationIds) {
      const profile = mediaApplicationProfiles[application];
      expect(profile.application).toBe(application);
      expect(profile.activity.application).toBe(application);
    }
  });

  it("names a record, child, file, and lookup kind that belong to the application", () => {
    for (const application of mediaApplicationIds) {
      const profile = mediaApplicationProfiles[application];
      expect(recordApplications[profile.record.kind]).toBe(application);
      for (const level of profile.children) {
        expect(recordApplications[level.kind]).toBe(application);
      }
      expect(fileApplications[profile.file.kind]).toBe(application);
      for (const lookup of profile.lookups) {
        expect(recordApplications[lookup.record]).toBe(application);
      }
    }
    expect(
      mediaApplicationIds.flatMap((application) =>
        mediaApplicationProfiles[application].lookups.map((lookup) => lookup.kind),
      ),
    ).toEqual([...mediaLookupKinds]);
  });

  it("gives the activity view the same record and child the profile states", () => {
    for (const application of mediaApplicationIds) {
      const profile = mediaApplicationProfiles[application];
      expect(profileFor(application)).toBe(profile.activity);
      expect(profile.activity.record).toBe(profile.record);
      expect(profile.activity.children).toEqual(profile.children);
      expect(profile.activity.detailParameter).toBe(profile.record.field);
      // A record's own history route is filtered by the record's own field;
      // the paged route names every record a query names, in one list.
      const history = profile.activity.history;
      expect(history.parameter).toBe(
        history.paged ? `${profile.record.field}s` : profile.record.field,
      );
    }
  });

  it("builds every payload that names a record with the record's own field", () => {
    for (const application of ["sonarr", "radarr"] as const) {
      const profile = mediaApplicationProfiles[application];
      const field = profile.record.field;
      expect(profile.importRowRecord({ mediaId: 7 })).toEqual({ [field]: 7 });
      expect(profile.importUnit).toBe("file");
      expect(profile.importScanQuery).toEqual({});
      expect(profile.importRowFlags).toEqual({});
      expect(profile.importCommand([{ path: "/a" }], "move")).toEqual({
        name: manualImportCommandName,
        importMode: "move",
        files: [{ path: "/a" }],
      });
      expect(profile.bulkFileBody(7, [1, 2])).toEqual({ [field]: 7, files: [1, 2] });
      expect(profile.moveBody({ recordId: 7, sourcePath: "/a", destinationPath: "/b" })).toEqual({
        sourcePath: "/a",
        destinationPath: "/b",
        [field]: 7,
      });
      expect(profile.renameQuery({ kind: profile.record.kind, id: 7 })[field]).toBe(7);
    }
  });

  it("builds Lidarr's writes with its own fields, and still serves no move", () => {
    const profile = mediaApplicationProfiles.lidarr;
    expect(profile.bulkFileBody(7, [1, 2])).toEqual({ artistId: 7, files: [1, 2] });
    // A move is not served: the command never saves the artist's new path.
    expect(() =>
      profile.moveBody({ recordId: 7, sourcePath: "/a", destinationPath: "/b" }),
    ).toThrow("lidarr: moving a title is not available");
    // An album narrows the preview of its artist rather than naming a route of its own.
    expect(profile.renameQuery({ kind: "artist", id: 7 })).toEqual({ artistId: 7 });
    expect(profile.renameQuery({ kind: "artist", id: 7, childId: 9 })).toEqual({
      artistId: 7,
      albumId: 9,
    });
    // Both choices, false included, so the instance's own default decides neither.
    expect(profile.deletionQuery({ deleteFiles: false, addImportListExclusion: false })).toEqual({
      deleteFiles: false,
      addImportListExclusion: false,
    });
    expect(profile.childMonitoring?.body([3, 4], false)).toEqual({
      albumIds: [3, 4],
      monitored: false,
    });
    expect(profile.file.parent).toEqual({ kind: "album", field: "albumId" });
  });

  it("adds a Lidarr artist with its monitor selection, and an album with only that album monitored", () => {
    const profile = mediaApplicationProfiles.lidarr;
    // `none` creates the artist unmonitored whatever `monitored` says, so it
    // is never sent as monitored.
    expect(profile.addOptions({ monitor: "none", searchOnAdd: false })).toEqual({
      monitor: "none",
      albumsToMonitor: [],
      monitored: false,
      searchForMissingAlbums: false,
    });
    expect(profile.addOptions({ monitor: "latest", searchOnAdd: true })).toEqual({
      monitor: "latest",
      albumsToMonitor: [],
      monitored: true,
      searchForMissingAlbums: true,
    });
    const candidate = {
      metadataId: "a-1",
      title: "Album",
      resource: { id: 0, foreignAlbumId: "a-1", monitored: false },
    };
    const request = {
      rootFolderPath: "/music",
      qualityProfileId: 1,
      metadataProfileId: 2,
      tagIds: [],
      monitor: "none",
      searchOnAdd: false,
    };
    const created = profile.childAdd?.payload(
      candidate,
      { status: "new", resource: { foreignArtistId: "r-1" } },
      request,
    );
    expect(created).toMatchObject({
      id: 0,
      foreignAlbumId: "a-1",
      monitored: true,
      addOptions: { searchForNewAlbum: false },
      artist: {
        foreignArtistId: "r-1",
        rootFolderPath: "/music",
        qualityProfileId: 1,
        metadataProfileId: 2,
        monitored: true,
        monitorNewItems: "none",
        addOptions: {
          monitor: "all",
          albumsToMonitor: ["a-1"],
          monitored: true,
          searchForMissingAlbums: false,
        },
      },
    });
    // An artist already in the library is sent as it reads, without the add's
    // choices and without any add options.
    const held = { id: 7, foreignArtistId: "r-1", qualityProfileId: 9, addOptions: null };
    expect(
      profile.childAdd?.payload(candidate, { status: "existing", resource: held }, request),
    ).toMatchObject({ artist: { id: 7, foreignArtistId: "r-1", qualityProfileId: 9 } });
    expect(
      profile.childAdd?.payload(candidate, { status: "existing", resource: held }, request)?.artist,
    ).not.toHaveProperty("addOptions");
  });

  it("imports into Lidarr by album, never scanning with the destructive replace default", () => {
    const profile = mediaApplicationProfiles.lidarr;
    expect(profile.importUnit).toBe("album");
    expect(profile.importScanQuery).toEqual({ replaceExistingFiles: false });
    // A manual-import row names its album, release, and tracks, and every row
    // carries the three flags at their non-destructive values, whatever it
    // names.
    expect(
      profile.importRowRecord({ mediaId: 7, albumId: 9, releaseId: 11, trackIds: [13, 12] }),
    ).toEqual({ artistId: 7, albumId: 9, albumReleaseId: 11, trackIds: [13, 12] });
    expect(profile.importRowFlags).toEqual({
      replaceExistingFiles: false,
      disableReleaseSwitching: false,
      additionalFile: false,
    });
    // The command carries its own replace flag, false, whatever it imports.
    expect(profile.importCommand([{ path: "/a" }], "copy")).toEqual({
      name: manualImportCommandName,
      importMode: "copy",
      replaceExistingFiles: false,
      files: [{ path: "/a" }],
    });
  });
});

describe("perMediaApplication", () => {
  it("reads one fact from every profile, keyed in declaration order", () => {
    const routes = perMediaApplication((profile) => profile.record.route);
    expect(Object.keys(routes)).toEqual([...mediaApplicationIds]);
    expect(routes).toEqual({ sonarr: "series", radarr: "movie", lidarr: "artist" });
  });
});

describe("kindOwners", () => {
  it("inverts the kinds the profiles name, in the order the kinds are declared", () => {
    const owners = kindOwners(mediaRecordKinds, (profile) => kindsOf(profile.recordRoutes));
    expect(Object.keys(owners)).toEqual([...mediaRecordKinds]);
    expect(owners).toEqual({
      series: "sonarr",
      season: "sonarr",
      episode: "sonarr",
      movie: "radarr",
      collection: "radarr",
      artist: "lidarr",
      album: "lidarr",
      track: "lidarr",
    });
    expect(recordApplications).toEqual(owners);
  });

  it("refuses a kind that no profile, or more than one, claims", () => {
    // Every profile claiming one kind claims it twice over.
    expect(() => kindOwners(["series"], () => ["series"])).toThrow(
      "media kind series must belong to exactly one application",
    );
    // A kind nobody claims is refused at run time as well as by the type check.
    expect(() =>
      // @ts-expect-error -- "collection" is claimed by no profile, so the call needs the kind it is missing.
      kindOwners(["movie", "collection"], (profile) =>
        profile.application === "radarr" ? ["movie"] : [],
      ),
    ).toThrow("media kind collection must belong to exactly one application");
  });
});

describe("kindFacts", () => {
  it("reads every kind's route and parent from the profile that owns the kind", () => {
    expect(recordRoutes).toEqual({
      series: "series",
      season: "series",
      episode: "episode",
      movie: "movie",
      collection: "collection",
      artist: "artist",
      album: "album",
      track: "track",
    });
    for (const application of mediaApplicationIds) {
      const profile = mediaApplicationProfiles[application];
      expect(recordRoutes[profile.record.kind]).toBe(profile.record.route);
      for (const level of profile.children) {
        expect(recordRoutes[level.kind]).toBe(level.route);
      }
      expect(fileResourcePath(profile.file.kind, 7)).toBe(`${profile.file.route}/7`);
      expect(fileParentKinds[profile.file.kind]).toBe(profile.file.parent.kind);
    }
  });

  it("refuses a kind its owner's profile does not describe", () => {
    expect(() => kindFacts(recordApplications, () => undefined)).toThrow(
      "media kind series is owned by a profile that does not describe it",
    );
  });
});

describe("episodesOf and modelsSeasons", () => {
  it("name the episodes and seasons only of an application whose records have them", () => {
    expect(episodesOf(mediaApplicationProfiles.sonarr)?.kind).toBe("episode");
    expect(episodesOf(mediaApplicationProfiles.sonarr.activity)?.kind).toBe("episode");
    expect(episodesOf(mediaApplicationProfiles.radarr)).toBeUndefined();
    expect(episodesOf(mediaApplicationProfiles.radarr.activity)).toBeUndefined();
    expect(modelsSeasons(mediaApplicationProfiles.sonarr)).toBe(true);
    expect(modelsSeasons(mediaApplicationProfiles.radarr)).toBe(false);
  });

  it("refuses children of any other kind, so they are never sent or read as episodes", () => {
    const children = mediaRecordKinds.filter((kind) => kind !== "episode");
    expect(children.length).toBeGreaterThan(0);
    for (const kind of children) {
      expect(episodesOf({ children: [{ kind, route: "child", field: "episodeId" }] }), kind).toBe(
        undefined,
      );
    }
    expect(episodesOf({ children: [] })).toBeUndefined();
  });
});

describe("lookupApplications", () => {
  it("is the inversion of the lookup kind each profile names", () => {
    expect(lookupApplications).toEqual(
      kindOwners(mediaLookupKinds, (profile) => profile.lookups.map((lookup) => lookup.kind)),
    );
    expect(lookupApplications).toEqual({
      series_lookup: "sonarr",
      movie_lookup: "radarr",
      artist_lookup: "lidarr",
      album_lookup: "lidarr",
    });
  });
});

describe("kind membership", () => {
  it("recognizes exactly the declared file and lookup kinds", () => {
    for (const kind of mediaKinds) {
      expect(isMediaFileKind(kind), kind).toBe(
        (mediaFileKinds as readonly string[]).includes(kind),
      );
      expect(isMediaLookupKind(kind), kind).toBe(
        (mediaLookupKinds as readonly string[]).includes(kind),
      );
    }
    for (const other of [undefined, null, 3, "", "media", "episode_files"]) {
      expect(isMediaFileKind(other)).toBe(false);
      expect(isMediaLookupKind(other)).toBe(false);
    }
  });
});
