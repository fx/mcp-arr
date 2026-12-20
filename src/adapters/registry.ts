import { z } from "zod";
import {
  type ApplicationApiVersion,
  type ApplicationDescriptor,
  type ApplicationId,
  applicationDescriptors,
} from "../applications.js";
import type { EnvironmentConfiguration, InstanceConfiguration } from "../config/environment.js";
import { findInstance } from "../config/environment.js";
import { createUpstreamClient, type FetchLike, type UpstreamClient } from "../http/client.js";
import { isUpstreamError, type UpstreamErrorKind } from "../http/errors.js";
import { carriesSecret, comparable } from "../http/secrets.js";
import { isMediaApplication } from "./library/model.js";
import { mediaApplicationProfiles } from "./media-application.js";
import { meetsMinimumVersion } from "./version.js";

export const systemStatusPath = "system/status";

const systemStatusSchema = z.object({
  version: z.string().min(1),
  appName: z.string().min(1).optional(),
});

export type SystemStatus = z.infer<typeof systemStatusSchema>;

interface CapabilityBase {
  readonly application: ApplicationId;
  readonly apiVersion: ApplicationApiVersion;
  readonly minimumVersion: string;
}

export interface UnconfiguredCapability {
  readonly application: ApplicationId;
  readonly status: "unconfigured";
}

export interface UpstreamFailure {
  readonly kind: UpstreamErrorKind;
  readonly message: string;
}

export interface UnavailableCapability extends CapabilityBase {
  readonly status: "unavailable";
  readonly failure: UpstreamFailure;
}

export interface UnsupportedCapability extends CapabilityBase {
  readonly status: "unsupported";
  readonly version: string;
}

export interface AvailableCapability extends CapabilityBase {
  readonly status: "available";
  readonly version: string;
}

export type ProbedCapability = UnavailableCapability | UnsupportedCapability | AvailableCapability;

export type ApplicationCapability = UnconfiguredCapability | ProbedCapability;

export interface ApplicationAdapter {
  readonly application: ApplicationId;
  readonly apiVersion: ApplicationApiVersion;
  readonly minimumVersion: string;
  readonly client: UpstreamClient;
  /** Probes `system/status`. Resolves with a capability instead of rejecting. */
  probe(): Promise<ProbedCapability>;
}

export interface AdapterRegistryDependencies {
  readonly fetch?: FetchLike | undefined;
  /** Abandons every upstream request the registry's clients make, as the client's own `signal` does. */
  readonly signal?: AbortSignal | undefined;
}

export interface AdapterRegistry {
  readonly adapters: readonly ApplicationAdapter[];
  adapter(application: ApplicationId): ApplicationAdapter | undefined;
  /** Probes every configured application; one failure never affects another. */
  probe(): Promise<readonly ApplicationCapability[]>;
  /**
   * The text with every configured API key taken out, or `undefined` where it
   * cannot be published at all. With normalization, hidden characters and
   * whitespace are treated as the sanitizer reads them before any match.
   * See {@link withholdSecrets}.
   */
  withholdSecrets(text: string, marker?: string, mode?: "normalized"): string | undefined;
  /** The clients' case-sensitive, normalized check against all configured keys. */
  carriesConfiguredKey(text: string): boolean;
  /** Whether a case-insensitive metadata id contains a configured key, even after normalization. */
  idCarriesConfiguredKey(id: string): boolean;
}

/** What a configured secret becomes where it appeared in published text. */
export const redactedSecretMarker = "[redacted key]";

/**
 * The shortest secret a marker may stand in for.
 *
 * Marking where a secret appeared tells a reader where its characters were,
 * and for a short secret that is most of the secret: replacing a three-letter
 * key in an ordinary title leaves the surrounding letters to say what it was.
 * Text carrying a shorter one is withheld whole instead.
 */
export const minimumMarkableSecretLength = 8;

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Takes every occurrence of the given secrets out of a piece of text.
 *
 * This is an exact-value rule, beside the shape rules the upstream text
 * sanitizer applies, because a configured key need not look like one: an
 * operator may have set a short or hand-written key that no credential shape
 * would match. Matching ignores case, since an upstream source may well have
 * changed it. A secret of at least {@link minimumMarkableSecretLength}
 * characters is replaced by `marker`, {@link redactedSecretMarker} unless the
 * caller needs another; text that carries a
 * shorter one, anywhere, is withheld whole and answers `undefined`, for the
 * reason that constant gives. Match on the untouched text, including starts
 * inside another match. Replacing one occurrence before looking for the
 * next would leave a readable fragment when two keys overlap.
 */
export function withholdSecrets(
  text: string,
  secrets: readonly string[],
  marker: string = redactedSecretMarker,
): string | undefined {
  const keys = [...new Set(secrets.filter((secret) => secret !== ""))];
  if (keys.length === 0) {
    return text;
  }
  for (const key of keys) {
    if (
      key.length < minimumMarkableSecretLength &&
      new RegExp(escapePattern(key), "iu").test(text)
    ) {
      return undefined;
    }
  }
  // At a shared start only the longest match matters. A zero-width
  // lookahead lets the next match begin anywhere, even inside this one.
  const alternatives = keys
    .sort((a, b) => b.length - a.length)
    .map(escapePattern)
    .join("|");
  const starts = new RegExp(`(?=(${alternatives}))`, "giu");
  let end = 0;
  let result = "";
  for (const match of text.matchAll(starts)) {
    const start = match.index;
    if (start >= end) {
      result += text.slice(end, start) + marker;
    }
    end = Math.max(end, start + (match[1]?.length ?? 0));
  }
  return result + text.slice(end);
}

/**
 * Wraps one upstream client as a version-aware application adapter. The client
 * is injected so adapter behavior can be tested without a network.
 */
export function createApplicationAdapter(
  descriptor: ApplicationDescriptor,
  client: UpstreamClient,
): ApplicationAdapter {
  const base: CapabilityBase = {
    application: descriptor.id,
    apiVersion: descriptor.apiVersion,
    minimumVersion: descriptor.minimumVersion,
  };

  const unavailable = (kind: UpstreamErrorKind, message: string): UnavailableCapability => ({
    ...base,
    status: "unavailable",
    failure: { kind, message },
  });

  return {
    application: descriptor.id,
    apiVersion: descriptor.apiVersion,
    minimumVersion: descriptor.minimumVersion,
    client,

    async probe(): Promise<ProbedCapability> {
      let body: unknown;
      try {
        body = await client.get(systemStatusPath);
      } catch (error) {
        return isUpstreamError(error)
          ? unavailable(error.kind, error.message)
          : unavailable(
              "unexpected-response",
              `${descriptor.id}: probing ${systemStatusPath} failed unexpectedly`,
            );
      }

      const parsed = systemStatusSchema.safeParse(body);
      if (!parsed.success) {
        return unavailable(
          "unexpected-response",
          `${descriptor.id}: ${systemStatusPath} did not report a usable version`,
        );
      }

      const version = parsed.data.version;
      return {
        ...base,
        status: meetsMinimumVersion(version, descriptor.minimumVersion)
          ? "available"
          : "unsupported",
        version,
      };
    },
  };
}

export function createAdapterRegistry(
  configuration: EnvironmentConfiguration,
  dependencies: AdapterRegistryDependencies = {},
): AdapterRegistry {
  const adapters: ApplicationAdapter[] = [];
  const byApplication = new Map<ApplicationId, ApplicationAdapter>();
  // Every configured key, held only so text can be checked against them. They
  // leave this closure as markers and never as values.
  const secrets = configuration.instances.map((instance) => instance.apiKey);
  // String metadata ids are matched and published in lower case. Compare
  // keys in the same spelling, preserving the usual check for hidden text.
  const idSecrets = secrets.map((secret) => secret.toLowerCase());
  const createClient = (
    descriptor: ApplicationDescriptor,
    instance: InstanceConfiguration,
  ): UpstreamClient =>
    createUpstreamClient({
      application: descriptor.id,
      baseUrl: instance.baseUrl,
      apiBasePath: descriptor.apiBasePath,
      apiKey: instance.apiKey,
      timeoutMs: configuration.upstreamTimeoutMs,
      fetch: dependencies.fetch,
      signal: dependencies.signal,
      metadataFailure: isMediaApplication(descriptor.id)
        ? mediaApplicationProfiles[descriptor.id].metadataFailure
        : undefined,
      // Every application's key, not only this one's: an instance can quote
      // another's, and none of them may be published.
      withheldSecrets: secrets,
    });

  for (const descriptor of applicationDescriptors) {
    const instance = findInstance(configuration, descriptor.id);
    if (instance === undefined) {
      continue;
    }
    const adapter = createApplicationAdapter(descriptor, createClient(descriptor, instance));
    adapters.push(adapter);
    byApplication.set(descriptor.id, adapter);
  }

  return {
    adapters,

    adapter(application: ApplicationId): ApplicationAdapter | undefined {
      return byApplication.get(application);
    },

    async probe(): Promise<readonly ApplicationCapability[]> {
      return Promise.all(
        applicationDescriptors.map(async (descriptor): Promise<ApplicationCapability> => {
          const adapter = byApplication.get(descriptor.id);
          return adapter === undefined
            ? { application: descriptor.id, status: "unconfigured" }
            : adapter.probe();
        }),
      );
    },

    withholdSecrets(text, marker, mode) {
      if (mode !== "normalized") {
        return withholdSecrets(text, secrets, marker);
      }
      // Normalize before marking so a split key and an overlapping intact
      // one are visible in the same pass. A key whose own spelling changes
      // may be marked only if present as configured. Otherwise apply the
      // same case-sensitive withholding rule as the upstream clients.
      const keys: string[] = [];
      for (const key of secrets) {
        const normalized = comparable(key);
        if (normalized === key) {
          keys.push(key);
        } else if (normalized.trim() !== "" && new RegExp(escapePattern(key), "iu").test(text)) {
          keys.push(normalized);
        } else if (carriesSecret(text, [key])) {
          return undefined;
        }
      }
      return withholdSecrets(comparable(text), keys, marker);
    },

    carriesConfiguredKey(text) {
      return carriesSecret(text, secrets);
    },

    idCarriesConfiguredKey(id) {
      return carriesSecret(id.toLowerCase(), idSecrets);
    },
  };
}
