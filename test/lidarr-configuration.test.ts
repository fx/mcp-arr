import { describe, expect, it } from "vitest";
import {
  applicationsForDomain,
  configurationDomains,
  configurationReadFor,
} from "../src/adapters/configuration/domains.js";
import {
  expectObservationError,
  expectObserved,
  observationRequest,
  observe,
  observedRecords,
} from "./support/configuration.js";
import { fixtureBody, jsonResponse, type UpstreamCall } from "./support/library.js";

/**
 * Observing a Lidarr 3.1.6.5079 instance's configuration, over the bodies it
 * returned for every domain it models.
 */

const lidarrDomains = configurationDomains.filter((domain) =>
  applicationsForDomain(domain).includes("lidarr"),
);

const recorded = new Map<string, unknown>();

/** Answers a request from the body recorded for its route, once it is loaded. */
function servingRecorded(call: UpstreamCall): Response {
  const route = call.url.pathname.replace(/^\/api\/v1\//u, "");
  return jsonResponse(recorded.get(route));
}

async function load(route: string): Promise<unknown> {
  const body = recorded.get(route) ?? (await fixtureBody("lidarr", route));
  recorded.set(route, body);
  return body;
}

describe("lidarr configuration domains", () => {
  it("models every domain the change names, and only those", () => {
    expect(lidarrDomains).toEqual([
      "indexers",
      "download_clients",
      "notifications",
      "import_lists",
      "metadata",
      "quality_profiles",
      "metadata_profiles",
      "custom_formats",
      "release_profiles",
      "delay_profiles",
      "tags",
      "root_folders",
      "remote_path_mappings",
      "import_list_exclusions",
    ]);
    expect(applicationsForDomain("metadata_profiles")).toEqual(["lidarr"]);
  });

  it("reads every domain from its recorded route and maps what the instance holds", async () => {
    for (const domain of lidarrDomains) {
      const read = configurationReadFor(domain, "lidarr");
      if (read === undefined) {
        throw new Error(`No Lidarr route for ${domain}`);
      }
      // Lidarr pages none of its configuration collections.
      expect(read.upstreamPaged, domain).toBe(false);
      const body = (await load(read.route)) as readonly unknown[];

      const { outcome, calls } = await observe(
        "lidarr",
        observationRequest(domain),
        servingRecorded,
      );
      expect(
        calls.map((call) => call.url.pathname),
        domain,
      ).toEqual([`/api/v1/${read.route}`]);
      expect(observedRecords(outcome).length, domain).toBe(Math.min(body.length, 25));
    }
  });

  it("reports a provider's built-in protocol by its normalized word and a plug-in's as unknown", async () => {
    const indexers = await load("indexer");
    const { outcome } = await observe("lidarr", observationRequest("indexers"), () =>
      jsonResponse(indexers),
    );
    const view = expectObserved(outcome).data;
    if (view.family !== "provider") {
      throw new Error("Expected providers");
    }
    expect(view.records.map((record) => record.protocol)).toEqual(["usenet", "usenet", "unknown"]);
  });

  it("observes a metadata profile's album types and release statuses as its entries", async () => {
    const profiles = await load("metadataprofile");
    const { outcome } = await observe("lidarr", observationRequest("metadata_profiles"), () =>
      jsonResponse(profiles),
    );
    const view = expectObserved(outcome).data;
    if (view.family !== "profile") {
      throw new Error("Expected profiles");
    }
    const [standard] = view.records;
    expect(standard?.ref).toEqual({ application: "lidarr", domain: "metadata_profiles", id: "1" });
    expect(standard?.name).toBe("Standard");
    expect(standard?.entries?.filter((entry) => entry.allowed === true)).toEqual([
      { name: "Album", allowed: true },
      { name: "Studio", allowed: true },
      { name: "Official", allowed: true },
    ]);
    expect(standard?.entries?.map((entry) => entry.name)).toContain("Bootleg");
    expect(standard?.withheld).toEqual({ count: 0 });
  });

  it("observes a delay profile's per-protocol policy as its entries, in preference order", async () => {
    const profiles = (await load("delayprofile")) as Record<string, unknown>[];
    const observeDelay = async (body: unknown) => {
      const view = expectObserved(
        (await observe("lidarr", observationRequest("delay_profiles"), () => jsonResponse(body)))
          .outcome,
      ).data;
      if (view.family !== "profile") {
        throw new Error("Expected profiles");
      }
      return view.records;
    };

    const [recorded] = await observeDelay(profiles);
    // The recorded instance allows every protocol with no delay: its two
    // built-ins first, then the seven a plug-in adds, each reported as
    // unknown rather than by its own class name.
    expect(recorded?.entries).toEqual([
      { name: "usenet", allowed: true, delayMinutes: 0 },
      { name: "torrent", allowed: true, delayMinutes: 0 },
      ...Array.from({ length: 7 }, () => ({ name: "unknown", allowed: true, delayMinutes: 0 })),
    ]);
    expect(recorded?.fields).toEqual(
      expect.arrayContaining([
        { name: "bypassIfHighestQuality", value: true },
        { name: "order", value: 2_147_483_647 },
      ]),
    );
    // Every key is accounted for but the tags, which no delay profile publishes.
    expect(recorded?.withheld).toEqual({ count: 1 });

    // A different policy observes differently: the record's own items, with
    // torrent preferred, usenet refused, and a delay.
    const [first] = profiles;
    const items = (first?.items ?? []) as Record<string, unknown>[];
    const [usenet, torrent, ...rest] = items;
    const [changed] = await observeDelay([
      {
        ...first,
        items: [{ ...torrent, delay: 120 }, { ...usenet, allowed: false }, ...rest],
      },
    ]);
    expect(changed?.entries?.slice(0, 2)).toEqual([
      { name: "torrent", allowed: true, delayMinutes: 120 },
      { name: "usenet", allowed: false, delayMinutes: 0 },
    ]);
  });

  it("publishes a root folder's add defaults as pointers and words", async () => {
    const folders = await load("rootfolder");
    const { outcome } = await observe("lidarr", observationRequest("root_folders"), () =>
      jsonResponse(folders),
    );
    const [folder] = observedRecords(outcome);
    expect(folder?.fields).toEqual(
      expect.arrayContaining([
        { name: "defaultQualityProfileId", value: 1 },
        { name: "defaultMetadataProfileId", value: 1 },
        { name: "defaultMonitorOption", value: "all" },
        { name: "defaultNewItemMonitorOption", value: "all" },
        { name: "defaultTags", value: [] },
      ]),
    );
  });

  it("windows the unpaged import-list exclusions after reading them once", async () => {
    // The recorded instance held no exclusion, so the rows are built in the
    // shape Lidarr 3.1.6.5079's `ImportListExclusionResource` serializes.
    const exclusions = Array.from({ length: 30 }, (_, index) => ({
      foreignId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      artistName: `Example Artist ${index + 1}`,
      id: index + 1,
    }));
    const first = await observe(
      "lidarr",
      observationRequest("import_list_exclusions", { paging: { pageSize: 25 } }),
      () => jsonResponse(exclusions),
    );
    const ok = expectObserved(first.outcome);
    expect(first.calls.map((call) => call.url.pathname + call.url.search)).toEqual([
      "/api/v1/importlistexclusion",
    ]);
    expect(ok.data.records).toHaveLength(25);
    expect(ok.data.records[0]?.fields).toEqual([
      { name: "foreignId", value: "00000000-0000-4000-8000-000000000001" },
      { name: "artistName", value: "Example Artist 1" },
    ]);
    expect(ok.continuation.hasMore).toBe(true);

    const second = await observe(
      "lidarr",
      observationRequest("import_list_exclusions", {
        paging: { pageSize: 25, cursor: ok.continuation.cursor },
      }),
      () => jsonResponse(exclusions),
    );
    expect(second.calls.map((call) => call.url.pathname + call.url.search)).toEqual([
      "/api/v1/importlistexclusion",
    ]);
    expect(observedRecords(second.outcome).map((record) => record.ref.id)).toEqual([
      "26",
      "27",
      "28",
      "29",
      "30",
    ]);
  });

  it("refuses a domain Lidarr does not model before reading anything", async () => {
    const { outcome, calls } = await observe("lidarr", observationRequest("applications"), () =>
      jsonResponse([]),
    );
    expect(expectObservationError(outcome).code).toBe("unsupported_capability");
    expect(calls).toEqual([]);
  });
});
