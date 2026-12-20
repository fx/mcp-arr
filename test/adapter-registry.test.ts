import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ApplicationCapability,
  createAdapterRegistry,
  createApplicationAdapter,
  minimumMarkableSecretLength,
  systemStatusPath,
  withholdSecrets,
} from "../src/adapters/registry.js";
import {
  type ApplicationId,
  applicationDescriptors,
  describeApplication,
} from "../src/applications.js";
import { parseEnvironment } from "../src/config/environment.js";
import type { FetchLike } from "../src/http/client.js";
import { loadFixture, type VersionedFixture } from "./support/fixtures.js";
import { readOnlyClient } from "./support/tool-context.js";

const fixtureRoot = fileURLToPath(new URL("./fixtures", import.meta.url));
const apiKeys: Readonly<Record<ApplicationId, string>> = {
  sonarr: "sonarr-secret-key",
  radarr: "radarr-secret-key",
  lidarr: "lidarr-secret-key",
  prowlarr: "prowlarr-secret-key",
};
const allApplicationsEnvironment = {
  SONARR_URL: "https://sonarr.example.invalid/sonarr",
  SONARR_API_KEY: apiKeys.sonarr,
  RADARR_URL: "https://radarr.example.invalid",
  RADARR_API_KEY: apiKeys.radarr,
  PROWLARR_URL: "http://prowlarr.example.invalid:9696",
  PROWLARR_API_KEY: apiKeys.prowlarr,
};

const statusFixtures = new Map<ApplicationId, VersionedFixture<Record<string, unknown>>>();

beforeAll(async () => {
  await Promise.all(
    applicationDescriptors.map(async (descriptor) => {
      const fixture = await loadFixture<Record<string, unknown>>(
        fixtureRoot,
        `${descriptor.id}/${descriptor.apiVersion}/${descriptor.minimumVersion}/system-status.json`,
      );
      statusFixtures.set(descriptor.id, fixture);
    }),
  );
});

function fixtureFor(application: ApplicationId): VersionedFixture<Record<string, unknown>> {
  const fixture = statusFixtures.get(application);
  if (fixture === undefined) {
    throw new Error(`Missing loaded fixture for ${application}`);
  }
  return fixture;
}

function applicationForUrl(url: string): ApplicationId {
  const descriptor = applicationDescriptors.find((candidate) =>
    url.includes(`${candidate.id}.example.invalid`),
  );
  if (descriptor === undefined) {
    throw new Error(`Unexpected upstream URL: ${url}`);
  }
  return descriptor.id;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function byApplication(
  capabilities: readonly ApplicationCapability[],
  application: ApplicationId,
): ApplicationCapability {
  const capability = capabilities.find((candidate) => candidate.application === application);
  if (capability === undefined) {
    throw new Error(`Missing capability for ${application}`);
  }
  return capability;
}

describe("createAdapterRegistry", () => {
  it("checks metadata ids against every configured key in their canonical spelling", () => {
    const registry = createAdapterRegistry(
      parseEnvironment({ ...allApplicationsEnvironment, RADARR_API_KEY: "dead\u200bBEEF" }),
    );
    expect(registry.idCarriesConfiguredKey("deadbeef-0000-4000-8000-000000000005")).toBe(true);
    expect(registry.idCarriesConfiguredKey(apiKeys.sonarr)).toBe(true);
    expect(registry.idCarriesConfiguredKey(apiKeys.prowlarr)).toBe(true);
    expect(registry.idCarriesConfiguredKey(apiKeys.lidarr)).toBe(false);
    expect(registry.idCarriesConfiguredKey("deadcafe-0000-4000-8000-000000000005")).toBe(false);
  });

  it("builds one adapter per configured application and none for the rest", () => {
    const registry = createAdapterRegistry(
      parseEnvironment({
        SONARR_URL: "https://sonarr.example.invalid/sonarr",
        SONARR_API_KEY: apiKeys.sonarr,
      }),
    );

    expect(registry.adapters.map((adapter) => adapter.application)).toEqual(["sonarr"]);
    const sonarr = registry.adapter("sonarr");
    expect(sonarr?.apiVersion).toBe("v3");
    expect(sonarr?.minimumVersion).toBe("4.0.19.2979");
    expect(sonarr?.client.apiBaseUrl).toBe("https://sonarr.example.invalid/sonarr/api/v3");
    expect(registry.adapter("radarr")).toBeUndefined();
    expect(registry.adapter("prowlarr")).toBeUndefined();
  });

  it("probes each configured application against its own API base and records availability", async () => {
    const requested: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      requested.push(url);
      const application = applicationForUrl(url);
      expect(new Headers(init.headers).get("X-Api-Key")).toBe(apiKeys[application]);
      return jsonResponse(fixtureFor(application).body);
    };

    const registry = createAdapterRegistry(parseEnvironment(allApplicationsEnvironment), {
      fetch: fetchImpl,
    });

    await expect(registry.probe()).resolves.toEqual([
      {
        application: "sonarr",
        status: "available",
        apiVersion: "v3",
        minimumVersion: "4.0.19.2979",
        version: "4.0.19.2979",
      },
      {
        application: "radarr",
        status: "available",
        apiVersion: "v3",
        minimumVersion: "6.3.0.10514",
        version: "6.3.0.10514",
      },
      { application: "lidarr", status: "unconfigured" },
      {
        application: "prowlarr",
        status: "available",
        apiVersion: "v1",
        minimumVersion: "2.5.2.5491",
        version: "2.5.2.5491",
      },
    ]);
    expect(requested.sort()).toEqual([
      "http://prowlarr.example.invalid:9696/api/v1/system/status",
      "https://radarr.example.invalid/api/v3/system/status",
      "https://sonarr.example.invalid/sonarr/api/v3/system/status",
    ]);
  });

  it("reports unconfigured applications without probing them", async () => {
    const requested: string[] = [];
    const registry = createAdapterRegistry(
      parseEnvironment({
        RADARR_URL: "https://radarr.example.invalid",
        RADARR_API_KEY: apiKeys.radarr,
      }),
      {
        fetch: async (url) => {
          requested.push(url);
          return jsonResponse(fixtureFor("radarr").body);
        },
      },
    );

    const capabilities = await registry.probe();
    expect(capabilities.map((capability) => capability.status)).toEqual([
      "unconfigured",
      "available",
      "unconfigured",
      "unconfigured",
    ]);
    expect(byApplication(capabilities, "sonarr")).toEqual({
      application: "sonarr",
      status: "unconfigured",
    });
    expect(requested).toEqual(["https://radarr.example.invalid/api/v3/system/status"]);
  });

  it("accepts a newer patch release and marks an older one unsupported", async () => {
    const versions: Readonly<Record<ApplicationId, string>> = {
      sonarr: "4.0.20.3000",
      radarr: "6.3.0.10514",
      lidarr: "3.1.6.5079",
      prowlarr: "2.5.1.5000",
    };
    const registry = createAdapterRegistry(parseEnvironment(allApplicationsEnvironment), {
      fetch: async (url) => {
        const application = applicationForUrl(url);
        return jsonResponse({ ...fixtureFor(application).body, version: versions[application] });
      },
    });

    const capabilities = await registry.probe();
    expect(capabilities.map((capability) => [capability.application, capability.status])).toEqual([
      ["sonarr", "available"],
      ["radarr", "available"],
      ["lidarr", "unconfigured"],
      ["prowlarr", "unsupported"],
    ]);
    expect(byApplication(capabilities, "prowlarr")).toMatchObject({
      status: "unsupported",
      version: "2.5.1.5000",
      minimumVersion: "2.5.2.5491",
    });
  });

  it("isolates a failing probe from the other applications", async () => {
    const registry = createAdapterRegistry(parseEnvironment(allApplicationsEnvironment), {
      fetch: async (url) => {
        const application = applicationForUrl(url);
        if (application === "sonarr") {
          return jsonResponse({ message: `rejected ${apiKeys.sonarr}` }, 401);
        }
        if (application === "radarr") {
          throw new TypeError("fetch failed");
        }
        return jsonResponse(fixtureFor("prowlarr").body);
      },
    });

    const capabilities = await registry.probe();
    expect(byApplication(capabilities, "sonarr")).toMatchObject({
      status: "unavailable",
      failure: { kind: "authentication" },
    });
    expect(byApplication(capabilities, "radarr")).toMatchObject({
      status: "unavailable",
      failure: { kind: "unavailable" },
    });
    expect(byApplication(capabilities, "prowlarr")).toMatchObject({ status: "available" });
    expect(JSON.stringify(capabilities)).not.toContain(apiKeys.sonarr);
  });

  it("treats an unusable status body as unavailable rather than crashing", async () => {
    const bodies: readonly unknown[] = [{}, { version: "" }, { version: 419 }, [], null, "status"];

    for (const body of bodies) {
      const registry = createAdapterRegistry(
        parseEnvironment({
          SONARR_URL: "https://sonarr.example.invalid/sonarr",
          SONARR_API_KEY: apiKeys.sonarr,
        }),
        { fetch: async () => jsonResponse(body) },
      );

      const capability = byApplication(await registry.probe(), "sonarr");
      expect(capability).toEqual({
        application: "sonarr",
        status: "unavailable",
        apiVersion: "v3",
        minimumVersion: "4.0.19.2979",
        failure: {
          kind: "unexpected-response",
          message: `sonarr: ${systemStatusPath} did not report a usable version`,
        },
      });
    }
  });

  it("gives every client it builds the configured upstream timeout", async () => {
    const registry = createAdapterRegistry(
      parseEnvironment({
        SONARR_URL: "https://sonarr.example.invalid/sonarr",
        SONARR_API_KEY: apiKeys.sonarr,
        ARR_UPSTREAM_TIMEOUT_MS: "5",
      }),
      {
        // Never answers, and rejects only when the client's own abort fires —
        // which is how the client tells a timeout from an unreachable
        // instance. A stub that ignored the signal could not produce one.
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      },
    );

    const adapter = registry.adapter("sonarr");
    expect(adapter).toBeDefined();
    // The number in the message is the one the client armed its timer with, so
    // a green assertion covers the whole path the configured value travels:
    // the environment, the parsed configuration, the registry, the client, and
    // the abort — without a network.
    await expect(adapter?.probe()).resolves.toMatchObject({
      status: "unavailable",
      failure: { kind: "timeout", message: expect.stringContaining("timed out after 5ms") },
    });
  });

  it("gives every client it builds the signal that abandons its requests", async () => {
    const abandon = new AbortController();
    let fetched = 0;
    const registry = createAdapterRegistry(parseEnvironment(allApplicationsEnvironment), {
      fetch: (_url, init) => {
        fetched += 1;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      },
      signal: abandon.signal,
    });

    const probing = registry.probe();
    await expect.poll(() => fetched).toBe(3);
    abandon.abort();
    const capabilities = await probing;
    expect(capabilities.map((capability) => capability.status)).toEqual([
      "unavailable",
      "unavailable",
      "unconfigured",
      "unavailable",
    ]);

    // And nothing is sent once it has aborted.
    await expect(registry.adapter("radarr")?.client.get("movie")).rejects.toMatchObject({
      kind: "unavailable",
    });
    expect(fetched).toBe(3);
  });
});

describe("createApplicationAdapter", () => {
  const descriptor = describeApplication("sonarr");

  it("probes system/status through the injected client", async () => {
    const requested: string[] = [];
    const adapter = createApplicationAdapter(
      descriptor,
      readOnlyClient(
        "sonarr",
        async (path) => {
          requested.push(path);
          return fixtureFor("sonarr").body;
        },
        "https://sonarr.example.invalid/sonarr/api/v3",
      ),
    );

    await expect(adapter.probe()).resolves.toEqual({
      application: "sonarr",
      status: "available",
      apiVersion: "v3",
      minimumVersion: "4.0.19.2979",
      version: "4.0.19.2979",
    });
    expect(requested).toEqual([systemStatusPath]);
  });

  it("normalizes a non-upstream failure without leaking its message", async () => {
    const adapter = createApplicationAdapter(
      descriptor,
      readOnlyClient(
        "sonarr",
        () => Promise.reject(new Error(`internal detail ${apiKeys.sonarr}`)),
        "https://sonarr.example.invalid/sonarr/api/v3",
      ),
    );

    const capability = await adapter.probe();
    expect(capability).toEqual({
      application: "sonarr",
      status: "unavailable",
      apiVersion: "v3",
      minimumVersion: "4.0.19.2979",
      failure: {
        kind: "unexpected-response",
        message: `sonarr: probing ${systemStatusPath} failed unexpectedly`,
      },
    });
    expect(JSON.stringify(capability)).not.toContain(apiKeys.sonarr);
  });
});

describe("withholdSecrets", () => {
  it("replaces every occurrence of a configured secret, whatever its case", () => {
    expect(
      withholdSecrets("a Plain-Key-Value then plain-key-value then PLAIN-KEY-VALUE", [
        "Plain-Key-Value",
      ]),
    ).toBe("a [redacted key] then [redacted key] then [redacted key]");
  });

  it("marks a secret of the minimum length and withholds text carrying a shorter one", () => {
    expect(minimumMarkableSecretLength).toBe(8);
    expect(withholdSecrets("x 12345678 y", ["12345678"])).toBe("x [redacted key] y");
    expect(withholdSecrets("x key-123 y", ["key-123"])).toBeUndefined();
    expect(withholdSecrets("x KEY-123 y", ["key-123"])).toBeUndefined();
    // Text that does not carry the short secret is untouched.
    expect(withholdSecrets("an ordinary title", ["key-123"])).toBe("an ordinary title");
  });

  it("covers intersecting and repeated occurrences without leaving a fragment", () => {
    for (const keys of [
      ["abcdEFGH", "efghIJKL"],
      ["efghIJKL", "abcdEFGH"],
    ]) {
      expect(withholdSecrets("x abcdefghijkl y", keys)).toBe("x [redacted key] y");
    }
    expect(withholdSecrets("x abcdabcdabcd y", ["abcdabcd"])).toBe("x [redacted key] y");
  });

  it("takes the longer of two overlapping secrets whole", () => {
    expect(withholdSecrets("x abcdefgh-ijklmnop y", ["abcdefgh", "abcdefgh-ijklmnop"])).toBe(
      "x [redacted key] y",
    );
  });

  it("matches a secret literally, regular-expression characters included", () => {
    expect(withholdSecrets("x a.b*c+d(e)f y", ["a.b*c+d(e)f"])).toBe("x [redacted key] y");
    expect(withholdSecrets("x aXbYcZdQeRf y", ["a.b*c+d(e)f"])).toBe("x aXbYcZdQeRf y");
  });

  it("ignores an empty secret", () => {
    expect(withholdSecrets("an ordinary title", [""])).toBe("an ordinary title");
  });

  it("is offered by the registry over the configured keys and no others", () => {
    const registry = createAdapterRegistry(
      parseEnvironment({
        SONARR_URL: "https://sonarr.example.invalid",
        SONARR_API_KEY: "Sonarr-Plain-Key",
        RADARR_URL: "https://radarr.example.invalid",
        RADARR_API_KEY: "key-123",
      }),
    );

    expect(registry.withholdSecrets("x Sonarr-Plain-Key y")).toBe("x [redacted key] y");
    expect(registry.withholdSecrets("x key-123 y")).toBeUndefined();
    expect(registry.withholdSecrets("x Other-Plain-Key y")).toBe("x Other-Plain-Key y");
  });
});
