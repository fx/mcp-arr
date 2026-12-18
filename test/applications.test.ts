import { describe, expect, it } from "vitest";
import { mediaActivityApplications } from "../src/adapters/activity/requests.js";
import { isMediaApplication, mediaApplications } from "../src/adapters/library/model.js";
import {
  applicationDescriptors,
  applicationIds,
  describeApplication,
  mediaApplicationIds,
} from "../src/applications.js";
import { mediaOperationApplications } from "../src/tools/operations.js";
import { mediaApplicationSchema } from "../src/tools/schemas/common.js";
import { minimumFixtureTuples } from "./support/fixtures.js";

describe("applicationDescriptors", () => {
  it("records the researched API versions, minimums, and environment variables", () => {
    expect(applicationDescriptors).toEqual([
      {
        id: "sonarr",
        apiVersion: "v3",
        apiBasePath: "/api/v3",
        minimumVersion: "4.0.19.2979",
        urlVariable: "SONARR_URL",
        apiKeyVariable: "SONARR_API_KEY",
      },
      {
        id: "radarr",
        apiVersion: "v3",
        apiBasePath: "/api/v3",
        minimumVersion: "6.3.0.10514",
        urlVariable: "RADARR_URL",
        apiKeyVariable: "RADARR_API_KEY",
      },
      {
        id: "lidarr",
        apiVersion: "v1",
        apiBasePath: "/api/v1",
        minimumVersion: "3.1.6.5079",
        urlVariable: "LIDARR_URL",
        apiKeyVariable: "LIDARR_API_KEY",
      },
      {
        id: "prowlarr",
        apiVersion: "v1",
        apiBasePath: "/api/v1",
        minimumVersion: "2.5.2.5491",
        urlVariable: "PROWLARR_URL",
        apiKeyVariable: "PROWLARR_API_KEY",
      },
    ]);
    expect(applicationDescriptors.map((descriptor) => descriptor.id)).toEqual([...applicationIds]);
  });

  it("records the minimum versions the fixtures are evidence for", () => {
    expect(
      applicationDescriptors.map(({ id, apiVersion, minimumVersion }) => ({
        application: id,
        apiVersion,
        version: minimumVersion,
      })),
    ).toEqual([...minimumFixtureTuples]);
  });
});

describe("describeApplication", () => {
  it("resolves every known application and rejects anything else", () => {
    for (const id of applicationIds) {
      expect(describeApplication(id).id).toBe(id);
    }
    expect(() => describeApplication("readarr" as (typeof applicationIds)[number])).toThrow(
      "Unknown application: readarr",
    );
  });
});

describe("mediaApplicationIds", () => {
  it("declares a subset of the applications, each once", () => {
    for (const application of mediaApplicationIds) {
      expect(applicationIds).toContain(application);
    }
    expect(new Set(mediaApplicationIds).size).toBe(mediaApplicationIds.length);
  });

  it("is the one enumeration every other enumeration of the set is derived from", () => {
    expect([...mediaApplications]).toEqual([...mediaApplicationIds]);
    expect([...mediaApplicationSchema.options]).toEqual([...mediaApplicationIds]);
    expect(applicationIds.filter((application) => isMediaApplication(application))).toEqual([
      ...mediaApplicationIds,
    ]);
  });

  it("is what every written-out media support list names members of", () => {
    for (const supported of [mediaActivityApplications, mediaOperationApplications]) {
      expect(supported.length).toBeGreaterThan(0);
      for (const application of supported) {
        expect(mediaApplicationIds).toContain(application);
      }
    }
  });
});
