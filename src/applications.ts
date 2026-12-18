export const applicationIds = ["sonarr", "radarr", "lidarr", "prowlarr"] as const;

export type ApplicationId = (typeof applicationIds)[number];

/**
 * The applications that own a media library, declared once. Prowlarr has none.
 *
 * Every other enumeration of this set — the library model's list and guard,
 * the published `application` enum of the media-only tool variants — is
 * derived from this one, and every behavior that differs between its members
 * is described per member in `src/adapters/media-application.ts`, in tables a
 * member added here fails to compile until it is described in.
 *
 * A list of the applications one operation serves is not an enumeration of
 * this set and is never derived from it: it is written out where the operation
 * is declared, so a member added here is refused by every operation that has
 * not deliberately been extended to serve it.
 */
export const mediaApplicationIds = [
  "sonarr",
  "radarr",
  "lidarr",
] as const satisfies readonly ApplicationId[];

export type MediaApplication = (typeof mediaApplicationIds)[number];

export type ApplicationApiVersion = "v1" | "v3";

export interface ApplicationDescriptor {
  readonly id: ApplicationId;
  readonly apiVersion: ApplicationApiVersion;
  readonly apiBasePath: string;
  readonly minimumVersion: string;
  readonly urlVariable: string;
  readonly apiKeyVariable: string;
}

function describe(
  id: ApplicationId,
  apiVersion: ApplicationApiVersion,
  minimumVersion: string,
): ApplicationDescriptor {
  const prefix = id.toUpperCase();
  return {
    id,
    apiVersion,
    apiBasePath: `/api/${apiVersion}`,
    minimumVersion,
    urlVariable: `${prefix}_URL`,
    apiKeyVariable: `${prefix}_API_KEY`,
  };
}

/**
 * The recorded minimum supported versions. Raise one only when the
 * implementation knowingly depends on behavior an older release lacks.
 */
export const applicationDescriptors: readonly ApplicationDescriptor[] = [
  describe("sonarr", "v3", "4.0.19.2979"),
  describe("radarr", "v3", "6.3.0.10514"),
  describe("lidarr", "v1", "3.1.6.5079"),
  describe("prowlarr", "v1", "2.5.2.5491"),
];

const descriptorsById = new Map<ApplicationId, ApplicationDescriptor>(
  applicationDescriptors.map((descriptor) => [descriptor.id, descriptor]),
);

export function describeApplication(id: ApplicationId): ApplicationDescriptor {
  const descriptor = descriptorsById.get(id);
  if (descriptor === undefined) {
    throw new Error(`Unknown application: ${id}`);
  }
  return descriptor;
}
