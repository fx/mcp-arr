import { describe, expect, it } from "vitest";
import { profileFor } from "../src/adapters/activity/media.js";
import { recordApplications } from "../src/adapters/library/changes.js";
import { fileApplications } from "../src/adapters/library/files.js";
import { mediaLookupKinds } from "../src/adapters/library/model.js";
import {
  mediaApplicationProfiles,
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
      if (profile.child !== undefined) {
        expect(recordApplications[profile.child.kind]).toBe(application);
      }
      expect(fileApplications[profile.file.kind]).toBe(application);
    }
    expect(
      mediaApplicationIds.map((application) => mediaApplicationProfiles[application].lookup.kind),
    ).toEqual([...mediaLookupKinds]);
  });

  it("gives the activity view the same record and child the profile states", () => {
    for (const application of mediaApplicationIds) {
      const profile = mediaApplicationProfiles[application];
      expect(profileFor(application)).toBe(profile.activity);
      expect(profile.activity.record).toBe(profile.record);
      expect(profile.activity.child).toBe(profile.child);
      expect(profile.activity.history.parameter).toBe(profile.record.field);
      expect(profile.activity.detailParameter).toBe(profile.record.field);
    }
  });

  it("builds every payload that names a record with the record's own field", () => {
    for (const application of mediaApplicationIds) {
      const profile = mediaApplicationProfiles[application];
      const field = profile.record.field;
      expect(profile.importRowRecord(7)).toEqual({ [field]: 7 });
      expect(profile.bulkFileBody(7, [1, 2])).toEqual({ [field]: 7, files: [1, 2] });
      expect(profile.moveBody({ recordId: 7, sourcePath: "/a", destinationPath: "/b" })).toEqual({
        sourcePath: "/a",
        destinationPath: "/b",
        [field]: 7,
      });
      expect(profile.renameQuery({ kind: profile.record.kind, id: 7 })[field]).toBe(7);
    }
  });
});

describe("perMediaApplication", () => {
  it("reads one fact from every profile, keyed in declaration order", () => {
    const routes = perMediaApplication((profile) => profile.record.route);
    expect(Object.keys(routes)).toEqual([...mediaApplicationIds]);
    expect(routes).toEqual({ sonarr: "series", radarr: "movie" });
  });
});
