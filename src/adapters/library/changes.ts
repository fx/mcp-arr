import { z } from "zod";
import type { UpstreamBody, UpstreamClient } from "../../http/client.js";
import { UpstreamError } from "../../http/errors.js";
import {
  type ChildAddParent,
  kindFacts,
  kindOwners,
  kindsOf,
  type MediaApplicationProfile,
  type MediaLookupProfile,
  mediaApplicationProfiles,
  perMediaApplication,
  type TitleRecordKind,
  titleRecordOf,
} from "../media-application.js";
import {
  type ConfigurationPointerKind,
  canonicalMetadataId,
  type MediaApplication,
  type MediaLookupKind,
  type MediaRecordKind,
  type MetadataId,
  mediaLookupKinds,
  mediaRecordKinds,
} from "./model.js";
import {
  count,
  optionalUpstreamId,
  parseUpstream,
  text,
  upstreamId,
  upstreamText,
  verbatim,
} from "./parse.js";

/**
 * The Sonarr and Radarr library write adapters.
 *
 * Two rules hold throughout. Nothing here decides whether a mutation may run —
 * the tool layer validates references, current state, and plan freshness, and
 * this module is reached only once it has. And every write is a read-modify-
 * write over the resource the instance itself returned: the fields a validated
 * intent changes are written over that resource and everything else is sent
 * back untouched, because these APIs replace a whole resource and a
 * hand-assembled payload would erase whatever this project does not model.
 */

const configurationRoutes: Readonly<Record<ConfigurationPointerKind, string>> = {
  quality_profile: "qualityprofile",
  root_folder: "rootfolder",
  tag: "tag",
  metadata_profile: "metadataprofile",
};

/**
 * Which application answers each lookup kind, derived from the lookup kind
 * each application's profile names.
 *
 * A candidate lookup is read through that application's profile, which names
 * the route, the field the metadata identifier is carried in, and the
 * metadata-identifier search term. Every application accepts a prefixed
 * identifier in place of a title, which is what lets an add intent re-read
 * exactly the candidate its reference names rather than searching for the
 * title again and hoping for the same result.
 */
export const lookupApplications: Readonly<Record<MediaLookupKind, MediaApplication>> = kindOwners(
  mediaLookupKinds,
  (profile) => profile.lookups.map((lookup) => lookup.kind),
);

/** Each lookup kind's own description, from the profile of the application that owns it. */
export const lookupProfiles: Readonly<Record<MediaLookupKind, MediaLookupProfile>> = kindFacts(
  lookupApplications,
  (profile, kind) => profile.lookups.find((lookup) => lookup.kind === kind),
);

/**
 * One upstream resource, kept whole.
 *
 * Only `id` is modelled, because only `id` is read: everything else travels
 * back to the instance exactly as it arrived. A loose object is what makes that
 * possible — a strict one would drop every field this project does not know
 * about, and the write would then erase them.
 */
const resourceSchema = z.looseObject({ id: upstreamId });

export type UpstreamResource = z.infer<typeof resourceSchema>;

const candidateSchema = z.looseObject({
  id: optionalUpstreamId,
  title: z.unknown().optional(),
  artistName: z.unknown().optional(),
  tvdbId: optionalUpstreamId,
  tmdbId: optionalUpstreamId,
  foreignArtistId: upstreamText,
  foreignAlbumId: upstreamText,
});

/**
 * One lookup's candidates, each holding the field that lookup names its title
 * in: a series, a movie, and an album are titled, and an artist is named. A
 * candidate without one is an answer this server cannot read.
 */
function candidatesSchema(lookup: MediaLookupProfile) {
  return z
    .array(candidateSchema)
    .refine((results) => results.every((result) => typeof result[lookup.titleField] === "string"));
}

const configurationSchema = z.looseObject({
  id: upstreamId,
  name: upstreamText,
  label: upstreamText,
  path: upstreamText,
});

const seasonMemberSchema = z.looseObject({ seasonNumber: upstreamId });

/** Whether a value is an identifier these applications give a record: a positive whole number. */
export function isUsableId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** One configuration object a mutation depends on, reduced to its identity. */
export interface ConfigurationRecord {
  readonly id: number;
  /** A profile's name, a tag's label, or a root folder's path. */
  readonly name?: string | undefined;
}

/** A metadata candidate an add intent may create a library record from. */
export interface LookupCandidate {
  /** As the metadata source writes it, which is what a payload naming it sends back. */
  readonly metadataId: MetadataId;
  readonly title: string;
  /** The library record this candidate already is, when the instance says so. */
  readonly existingId?: number | undefined;
  readonly resource: UpstreamResource;
}

export interface AddMediaRequest {
  /** Absent to leave the candidate's own, for a caller that does not choose one. */
  readonly rootFolderPath?: string | undefined;
  /** Absent to leave the candidate's own, for a caller that does not choose one. */
  readonly qualityProfileId?: number | undefined;
  /**
   * The tags to write over the candidate's own, or `undefined` to keep the
   * tags the lookup proposed. An explicit empty list clears them.
   */
  readonly tagIds?: readonly number[] | undefined;
  /** Absent where the application has no metadata profile. */
  readonly metadataProfileId?: number | undefined;
  /** The normalized monitor selection, already checked against the application. */
  readonly monitor: string;
  /** Absent where the application does not model new-item monitoring. */
  readonly monitorNewItems?: string | undefined;
  readonly searchOnAdd: boolean;
}

/** The typed edits one record-level mutation may carry. */
export interface RecordChanges {
  readonly monitored?: boolean | undefined;
  readonly qualityProfileId?: number | undefined;
  readonly metadataProfileId?: number | undefined;
  readonly monitorNewItems?: string | undefined;
  readonly rootFolderPath?: string | undefined;
  readonly seriesType?: string | undefined;
  readonly minimumAvailability?: string | undefined;
  readonly tagIds?: readonly number[] | undefined;
}

export type ResourceRewrite =
  /**
   * The rewritten resource is itself a resource, not merely a body, so a second
   * change to the same record can be applied on top of it rather than on top of
   * a copy that predates the first.
   */
  | { readonly status: "ok"; readonly resource: UpstreamResource; readonly changed: boolean }
  | { readonly status: "blocked"; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Which applications model which record kind.
 *
 * A season and an episode belong to Sonarr and a collection to Radarr, so the
 * pairing is stated once, in each application's profile, rather than being
 * rediscovered by whichever upstream route happened to answer with a 404.
 */
export const recordApplications: Readonly<Record<MediaRecordKind, MediaApplication>> = kindOwners(
  mediaRecordKinds,
  (profile) => kindsOf(profile.recordRoutes),
);

/**
 * The route of the resource each record kind lives in, as the application that
 * owns the kind names it. A season is not its own upstream resource; it is a
 * member of its series, so it shares its series' route.
 */
export const recordRoutes: Readonly<Record<MediaRecordKind, string>> = kindFacts(
  recordApplications,
  (profile, kind) => profile.recordRoutes[kind],
);

/**
 * The monitor selections each application actually models, as each
 * application's profile states them.
 */
export const monitorSelections: Readonly<Record<MediaApplication, readonly string[]>> =
  perMediaApplication((profile) => profile.monitorSelections);

export function supportsMonitorSelection(application: MediaApplication, monitor: string): boolean {
  return monitorSelections[application].includes(monitor);
}

async function readResource(
  client: UpstreamClient,
  application: MediaApplication,
  route: string,
): Promise<UpstreamResource> {
  return parseUpstream(resourceSchema, await client.get(route), application, route);
}

/**
 * The route of the resource one record lives in.
 *
 * A season resolves to its series, because that is the resource the instance
 * stores it in. Several record kinds therefore share a path, which is exactly
 * why a caller that has to group records by the resource they belong to must
 * group them by this and not by their kind.
 */
export function recordResourcePath(kind: MediaRecordKind, id: number): string {
  return `${recordRoutes[kind]}/${id}`;
}

export function readRecordResource(
  client: UpstreamClient,
  application: MediaApplication,
  kind: MediaRecordKind,
  id: number,
): Promise<UpstreamResource> {
  return readResource(client, application, recordResourcePath(kind, id));
}

/** Sends one whole resource back to the route it was read from. */
export function writeResource(
  client: UpstreamClient,
  path: string,
  resource: UpstreamBody,
): Promise<unknown> {
  return client.put(path, resource);
}

/** Every configuration object of one kind, reduced to identity and name. */
export async function readConfigurationRecords(
  client: UpstreamClient,
  application: MediaApplication,
  kind: ConfigurationPointerKind,
): Promise<readonly ConfigurationRecord[]> {
  const route = configurationRoutes[kind];
  const records = parseUpstream(
    z.array(configurationSchema),
    await client.get(route),
    application,
    route,
  );
  // A root folder named by its path has no other name: one reporting no
  // path is reported with none, and nothing will send its display name as a
  // destination on disk. The path is kept as written, trailing space and all.
  const byPath = kind === "root_folder" && mediaApplicationProfiles[application].rootFoldersByPath;
  return records.map((record) => ({
    id: record.id,
    name: byPath
      ? verbatim(record.path)
      : (text(record.name) ?? text(record.label) ?? text(record.path)),
  }));
}

/**
 * One quality a profile lists, with the vertical resolution its definition
 * names when the instance reports a usable one.
 */
export interface ProfileQuality {
  readonly id: number;
  readonly resolution?: number | undefined;
}

/**
 * One entry of a profile's quality list: a single quality, or a group of them
 * with an identifier of its own that a cutoff can name.
 */
export interface ProfileQualityItem {
  /** The group's own identifier; absent for an entry that is one quality. */
  readonly groupId?: number | undefined;
  readonly allowed: boolean;
  readonly qualities: readonly ProfileQuality[];
}

/** A quality profile, reduced to what choosing one by resolution reads. */
export interface QualityProfileRecord {
  readonly id: number;
  readonly name?: string | undefined;
  /** The quality or group identifier upgrades stop at, when readable. */
  readonly cutoff?: number | undefined;
  readonly items: readonly ProfileQualityItem[];
}

/** The quality profiles an instance answered with. */
export interface QualityProfileList {
  readonly profiles: readonly QualityProfileRecord[];
  /**
   * Those with no usable identifier, each under an id of zero, which no profile
   * has: nothing can be added with one, but a choice may rest on it. A row that
   * is no profile at all is one that says nothing.
   */
  readonly unidentified: readonly QualityProfileRecord[];
}

const profileQualitySchema = z.looseObject({
  quality: z.looseObject({ id: upstreamId, resolution: z.unknown() }),
  allowed: z.unknown(),
});

const profileGroupSchema = z.looseObject({
  id: upstreamId,
  items: z.array(z.unknown()),
  allowed: z.unknown(),
});

const qualityProfileSchema = z.looseObject({
  id: z.unknown().optional(),
  name: z.unknown().optional(),
  cutoff: z.unknown().optional(),
  items: z.unknown().optional(),
});

function profileQuality(value: unknown): ProfileQuality | undefined {
  const parsed = profileQualitySchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const resolution = parsed.data.quality.resolution;
  return {
    id: parsed.data.quality.id,
    resolution:
      typeof resolution === "number" && Number.isInteger(resolution) && resolution > 0
        ? resolution
        : undefined,
  };
}

/**
 * Reads one entry of a profile's quality list, or `undefined` for one this
 * server cannot read. A group is recognised by carrying its own identifier and
 * a nested list; a single quality by carrying its quality definition.
 */
function profileQualityItem(value: unknown): ProfileQualityItem | undefined {
  const allowed = isRecord(value) && value.allowed === true;
  const group = profileGroupSchema.safeParse(value);
  if (group.success && !isRecord(group.data.quality)) {
    const qualities = group.data.items
      .map(profileQuality)
      .filter((quality): quality is ProfileQuality => quality !== undefined);
    return { groupId: group.data.id, allowed, qualities };
  }
  const quality = profileQuality(value);
  return quality === undefined ? undefined : { allowed, qualities: [quality] };
}

/**
 * Every quality profile, with its cutoff and nested quality list.
 *
 * Read tolerantly, member by member. A profile with no usable identifier is
 * told apart, because nothing could ever be added with it, and kept, because a
 * choice of the only profile, or of the one nearest a resolution, rests on all
 * of them. A profile whose name,
 * cutoff, or quality entries arrive in a shape this server does not model keeps
 * what it could read and loses the rest. What that costs is decided where a
 * resolution is derived — a cutoff that names nothing readable gives its
 * profile no resolution — so an unreadable profile is never chosen by
 * resolution and nothing else fails because of it. Only a body that is not a
 * list at all is an unexpected response.
 *
 * The answer is a plain list, never a page, so nothing is left out of it.
 */
export async function readQualityProfiles(
  client: UpstreamClient,
  application: MediaApplication,
): Promise<QualityProfileList> {
  const route = configurationRoutes.quality_profile;
  const records = parseUpstream(z.array(z.unknown()), await client.get(route), application, route);
  const profiles: QualityProfileRecord[] = [];
  const unidentified: QualityProfileRecord[] = [];
  for (const record of records) {
    const { id, name, cutoff, items } = qualityProfileSchema.safeParse(record).data ?? {};
    const identified = isUsableId(id);
    (identified ? profiles : unidentified).push({
      id: identified ? id : 0,
      name: typeof name === "string" ? text(name) : undefined,
      cutoff: typeof cutoff === "number" && Number.isInteger(cutoff) ? cutoff : undefined,
      items: (Array.isArray(items) ? items : [])
        .map(profileQualityItem)
        .filter((item): item is ProfileQualityItem => item !== undefined),
    });
  }
  return { profiles, unidentified };
}

/**
 * Re-reads the candidate an add reference names.
 *
 * The lookup is repeated by metadata identifier rather than by the term the
 * caller originally searched for, so the candidate that comes back is the one
 * the reference stands for. Its `id` is what makes duplicate detection possible
 * without a second pass over the whole library: the instance itself reports the
 * library record a candidate already is.
 *
 * An absent `id` says a candidate is in no library, and is the ordinary answer
 * for a new title. Sonarr 4.0.19.2979, Radarr 6.3.0.10514, and Lidarr 3.1.6.5079
 * declare `RestResource.Id` with `JsonIgnoreCondition.WhenWritingDefault`, so an
 * id of zero is left out of the answer, and zero means the same. For a term
 * naming an identifier, `SkyHookProxy` asks Sonarr's and Radarr's own library
 * first (`FindByTvdbId`, `FindByTmdbId`), so a title they hold comes back with
 * its id. A null or negative id is one none of them writes, and says nothing,
 * and neither do several rows of one title that disagree about it. Where the
 * lookup is all that answers, either is refused. An application whose library
 * is asked for the title itself reports no `existingId` for either: that read
 * decides before a create, and a lost create stays unknown.
 */
export async function readLookupCandidate(
  client: UpstreamClient,
  application: MediaApplication,
  kind: MediaLookupKind,
  metadataId: MetadataId,
): Promise<LookupCandidate | undefined> {
  const lookup = lookupProfiles[kind];
  const route = lookup.route;
  const body = await client.get(route, { term: lookup.term(metadataId) });
  const results = parseUpstream(candidatesSchema(lookup), body, application, route);
  // A MusicBrainz id is compared in its canonical form, so one the source
  // writes in another case, or padded, is still the one asked for; an integer
  // id is compared as it is.
  const matches = results.filter((result) => {
    const found = result[lookup.metadataIdField];
    return typeof found === "string"
      ? canonicalMetadataId(found) === canonicalMetadataId(metadataId)
      : found === metadataId;
  });
  const [match] = matches;
  if (match === undefined) {
    return undefined;
  }
  const held = match.id ?? 0;
  const unknown = held < 0 || matches.some(({ id = 0 }) => id !== held);
  if (unknown && mediaApplicationProfiles[application].findTitle === undefined) {
    throw new UpstreamError("unexpected-response", { application, operation: route });
  }
  const existingId = unknown ? undefined : count(match.id);
  const found = match[lookup.metadataIdField];
  return {
    metadataId: typeof found === "string" ? found : metadataId,
    title: String(match[lookup.titleField]),
    existingId: existingId !== undefined && existingId > 0 ? existingId : undefined,
    resource: { ...match, id: existingId ?? 0 },
  };
}

/**
 * Builds the create payload for one candidate.
 *
 * The candidate resource the instance returned is the base, so an add sends
 * back the metadata the application itself produced; only the caller's explicit
 * choices are written over it — the tags among them only when the request
 * names some. Search-on-add is passed through exactly as supplied and is never
 * defaulted to true here or anywhere below.
 */
export function addMediaPayload(
  application: MediaApplication,
  candidate: LookupCandidate,
  request: AddMediaRequest,
): UpstreamBody {
  return {
    ...candidate.resource,
    id: 0,
    ...(request.rootFolderPath === undefined ? {} : { rootFolderPath: request.rootFolderPath }),
    ...(request.qualityProfileId === undefined
      ? {}
      : { qualityProfileId: request.qualityProfileId }),
    ...(request.metadataProfileId === undefined
      ? {}
      : { metadataProfileId: request.metadataProfileId }),
    monitored: request.monitor !== "none",
    ...(request.monitorNewItems === undefined ? {} : { monitorNewItems: request.monitorNewItems }),
    ...(request.tagIds === undefined ? {} : { tags: [...request.tagIds] }),
    addOptions: mediaApplicationProfiles[application].addOptions(request),
  };
}

/**
 * Creates one of the application's own top-level records and confirms what
 * came back.
 *
 * A create is confirmed by the record the instance returns, so the answer is
 * held to actually being one: an empty body is reported as unconfirmed, and a
 * body that is not a record with a real identifier is an unexpected response
 * rather than a success. Neither is treated as a failure, because the request
 * was sent and may well have been accepted.
 */
export function createMedia(
  client: UpstreamClient,
  application: MediaApplication,
  payload: UpstreamBody,
): Promise<UpstreamResource | undefined> {
  return createRecord(client, titleRecordOf[application], payload);
}

/**
 * Creates one title of a record kind, on that kind's own route through the
 * application that owns it, and confirms what came back as {@link createMedia}
 * does. Only a title's own record kind is accepted: a season is created with
 * its series, never on its own.
 */
export function createRecord(
  client: UpstreamClient,
  kind: TitleRecordKind,
  payload: UpstreamBody,
): Promise<UpstreamResource | undefined> {
  return createOnRoute(client, kind, payload);
}

/**
 * Creates one record below a title — a Lidarr album — on its own route, with
 * its title nested in the payload, and confirms what came back as
 * {@link createMedia} does.
 */
export function createChildRecord(
  client: UpstreamClient,
  kind: MediaRecordKind,
  payload: UpstreamBody,
): Promise<UpstreamResource | undefined> {
  return createOnRoute(client, kind, payload);
}

async function createOnRoute(
  client: UpstreamClient,
  kind: MediaRecordKind,
  payload: UpstreamBody,
): Promise<UpstreamResource | undefined> {
  const application = recordApplications[kind];
  const route = recordRoutes[kind];
  const body = await client.post(route, payload);
  if (body === undefined) {
    return undefined;
  }
  const created = parseUpstream(resourceSchema, body, application, route);
  return created.id > 0 ? created : undefined;
}

/**
 * The title a record below one names: the artist an album is filed under, by
 * the field the application's rows name their title in.
 */
export function titleIdOf(
  resource: UpstreamResource,
  profile: MediaApplicationProfile,
): number | undefined {
  const id = resource[profile.record.field];
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** Only a reply for the requested record can establish its local id. */
export function confirmedAddRecordId(
  created: UpstreamResource,
  candidate: LookupCandidate,
  metadataIdField: string,
): number | undefined {
  const metadataId = created[metadataIdField];
  return typeof metadataId === "string" &&
    canonicalMetadataId(metadataId) === canonicalMetadataId(candidate.metadataId)
    ? created.id
    : undefined;
}

/**
 * The local artist a create reply confirms, for a later deletion read.
 * An album id belongs to the album, and a lookup's nested artist can be
 * stale. Use the parent id on the created record only when the record
 * matches the candidate and any other artist identities agree.
 */
export function confirmedAddTitleId(
  profile: MediaApplicationProfile,
  created: UpstreamResource,
  candidate: LookupCandidate,
  parent?: ChildAddParent,
): number | undefined {
  const child = profile.childAdd;
  if (!child) return undefined;
  if (!parent) return confirmedAddRecordId(created, candidate, child.parentMetadataIdField);
  if (confirmedAddRecordId(created, candidate, child.metadataIdField) === undefined)
    return undefined;
  const id = titleIdOf(created, profile);
  if (id === undefined || (parent.status === "existing" && id !== parent.resource.id))
    return undefined;
  const nested = created[child.parentResource];
  if (nested !== undefined && nested !== null) {
    if (typeof nested !== "object" || Array.isArray(nested)) return undefined;
    const artist = nested as Record<string, unknown>;
    if (artist.id !== undefined && artist.id !== id) return undefined;
    const reported = artist[child.parentMetadataIdField];
    const expected = parent.resource[child.parentMetadataIdField];
    if (
      reported !== undefined &&
      (typeof reported !== "string" ||
        typeof expected !== "string" ||
        canonicalMetadataId(reported) !== canonicalMetadataId(expected))
    ) {
      return undefined;
    }
  }
  return id;
}

/**
 * Radarr's own spelling of each normalized availability value.
 *
 * The published surface names these concepts in its own vocabulary, so the one
 * that is two words upstream has to be translated on the way out; sending the
 * normalized spelling would either be rejected or set an availability the
 * caller did not ask for. Every other value this project writes — the series
 * types, the monitor selections — is already spelled identically upstream and
 * needs no table of its own.
 */
const radarrAvailabilityValues: Readonly<Record<string, string>> = {
  tba: "tba",
  announced: "announced",
  in_cinemas: "inCinemas",
  released: "released",
};

function radarrAvailability(value: string): string {
  return radarrAvailabilityValues[value] ?? value;
}

/** The folder a path ends in, which is what a record keeps when its root moves. */
function folderName(path: string): string | undefined {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const name = separator < 0 ? trimmed : trimmed.slice(separator + 1);
  return name === "" ? undefined : name;
}

/**
 * Places a record's own folder under a different root.
 *
 * The separator is taken from the root the instance reported rather than from
 * this process, because the instance may well run on a different platform than
 * the server does. Neither half is caller-authored: the root comes from the
 * instance's own root-folder list and the folder name from the record's current
 * path, so no supplied string can steer where a record points.
 *
 * Exported because a move has to arrive at the same answer this does. Re-pointing
 * a record without touching the disk and asking the application to move it are
 * two requests about one destination, and computing that destination twice is
 * how they would come to disagree about where the record ends up.
 */
export function relocatePath(currentPath: string, rootFolderPath: string): string | undefined {
  const name = folderName(currentPath);
  if (name === undefined) {
    return undefined;
  }
  const root = rootFolderPath.replace(/[\\/]+$/u, "");
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return `${root}${separator}${name}`;
}

function seasonMembers(resource: UpstreamResource): readonly unknown[] {
  const seasons = resource.seasons;
  return Array.isArray(seasons) ? seasons : [];
}

/**
 * Rewrites one season's monitored flag inside its series resource.
 *
 * The rest of the season list is carried through untouched, so a change to one
 * season cannot silently re-state the monitoring of the others.
 */
function rewriteSeason(
  resource: UpstreamResource,
  seasonNumber: number,
  monitored: boolean,
): ResourceRewrite {
  const members = seasonMembers(resource);
  const parsed = members.map((member) => seasonMemberSchema.safeParse(member));
  const index = parsed.findIndex(
    (member) => member.success && member.data.seasonNumber === seasonNumber,
  );
  const current = parsed[index];
  if (index < 0 || current === undefined || !current.success) {
    return { status: "blocked", reason: "that season is no longer part of this series" };
  }

  const changed = current.data.monitored !== monitored;
  return {
    status: "ok",
    changed,
    resource: {
      ...resource,
      seasons: members.map((member, position) =>
        position === index && isRecord(member) ? { ...member, monitored } : member,
      ),
    },
  };
}

export interface RewriteOptions {
  readonly kind: MediaRecordKind;
  /** Set when the change targets one season of the series resource in hand. */
  readonly seasonNumber?: number | undefined;
  readonly changes: RecordChanges;
}

/**
 * Writes the typed changes over the resource the instance returned.
 *
 * A field the intent did not name is not touched, and the answer says whether
 * anything actually differs — an item already in the requested state is worth
 * reporting as such rather than sending an identical resource back and calling
 * it a change.
 */
export function rewriteResource(
  resource: UpstreamResource,
  options: RewriteOptions,
): ResourceRewrite {
  const changes = options.changes;
  if (options.seasonNumber !== undefined) {
    if (changes.monitored === undefined) {
      return { status: "blocked", reason: "a season accepts only a monitoring change" };
    }
    return rewriteSeason(resource, options.seasonNumber, changes.monitored);
  }

  const rewritten: UpstreamResource = { ...resource };
  let changed = false;
  const set = (property: string, value: unknown): void => {
    if (rewritten[property] !== value) {
      changed = true;
    }
    rewritten[property] = value;
  };

  if (changes.monitored !== undefined) {
    set("monitored", changes.monitored);
  }
  if (changes.qualityProfileId !== undefined) {
    set("qualityProfileId", changes.qualityProfileId);
  }
  if (changes.metadataProfileId !== undefined) {
    set("metadataProfileId", changes.metadataProfileId);
  }
  if (changes.monitorNewItems !== undefined) {
    set("monitorNewItems", changes.monitorNewItems);
  }
  if (changes.seriesType !== undefined) {
    set("seriesType", changes.seriesType);
  }
  if (changes.minimumAvailability !== undefined) {
    set("minimumAvailability", radarrAvailability(changes.minimumAvailability));
  }
  if (changes.tagIds !== undefined) {
    const current = Array.isArray(resource.tags) ? resource.tags : [];
    const wanted = [...changes.tagIds];
    if (current.length !== wanted.length || wanted.some((tag, index) => current[index] !== tag)) {
      changed = true;
    }
    rewritten.tags = wanted;
  }
  if (changes.rootFolderPath !== undefined) {
    // Where root folders are named by their paths, the record's own folder is
    // kept as written too, so the folder it keeps under the new root is its own.
    const currentPath = mediaApplicationProfiles[recordApplications[options.kind]].rootFoldersByPath
      ? verbatim(resource.path)
      : text(typeof resource.path === "string" ? resource.path : undefined);
    if (currentPath === undefined) {
      return {
        status: "blocked",
        reason: "this record reports no current path, so its root folder cannot be changed",
      };
    }
    const relocated = relocatePath(currentPath, changes.rootFolderPath);
    if (relocated === undefined) {
      return { status: "blocked", reason: "this record's current path names no folder to move" };
    }
    set("rootFolderPath", changes.rootFolderPath);
    set("path", relocated);
  }

  return { status: "ok", changed, resource: rewritten };
}

/**
 * The state one record's read set is built from.
 *
 * Everything a change here depends on is listed, and nothing else is: the
 * fingerprint has to move when the record's monitoring, profile, tags, type, or
 * location moves, and must not move because an unrelated field of a large
 * resource did. The parts are named in a fixed order authored here.
 */
export function recordState(
  application: MediaApplication,
  resource: UpstreamResource,
  seasonNumber?: number,
): Readonly<Record<string, unknown>> {
  const profile = mediaApplicationProfiles[application];
  if (seasonNumber !== undefined) {
    const member = seasonMembers(resource)
      .map((season) => seasonMemberSchema.safeParse(season))
      .find((season) => season.success && season.data.seasonNumber === seasonNumber);
    return {
      id: resource.id,
      seasonNumber,
      present: member?.success === true,
      monitored: member?.success === true ? member.data.monitored : undefined,
    };
  }

  return {
    id: resource.id,
    monitored: resource.monitored,
    qualityProfileId: resource.qualityProfileId,
    // Only where this tool models them: a Sonarr series carries new-item
    // monitoring too, which no change here can set or disclose.
    metadataProfileId: profile.metadataProfiles ? resource.metadataProfileId : undefined,
    monitorNewItems:
      profile.newItemMonitorSelections.length > 0 ? resource.monitorNewItems : undefined,
    path: resource.path,
    rootFolderPath: resource.rootFolderPath,
    seriesType: resource.seriesType,
    minimumAvailability: resource.minimumAvailability,
    tags: Array.isArray(resource.tags) ? resource.tags : undefined,
  };
}

/**
 * The current tag list of a record, as the identifiers an edit works from, or
 * `undefined` where the record does not say which tags it has.
 *
 * Sonarr, Radarr, and Lidarr write `tags` on every series, movie, collection,
 * and artist record, as an empty list where it has none (a collection stored
 * before Radarr gave them tags included), and their serializer leaves a member
 * out only when it is null. So only a list is an answer: a missing or null one,
 * or one holding an entry that is no tag identifier, is not known, and an edit
 * written over it would erase the tags it did not say.
 */
export function currentTagIds(resource: UpstreamResource): readonly number[] | undefined {
  const tags = resource.tags;
  return Array.isArray(tags) && tags.every(isUsableId) ? tags : undefined;
}

/**
 * Whether a record still carries the add options its add asked for, which an
 * application that keeps them there clears once it has applied them. Lidarr's
 * serializer omits a null member, so an absent and a null value both mean the
 * actions have run.
 */
export function hasPendingAddOptions(resource: UpstreamResource): boolean {
  return resource.addOptions !== undefined && resource.addOptions !== null;
}

/** A child missing both a library record and a lookup parent might
 * belong to any title. Check the same collection as readRecordTitles
 * in one request, keeping only the answer to the setup check. */
export async function hasPendingTitleAdd(
  client: UpstreamClient,
  kind: TitleRecordKind,
): Promise<boolean> {
  const route = recordRoutes[kind];
  const records = parseUpstream(
    z.array(resourceSchema),
    await client.get(route),
    recordApplications[kind],
    route,
  );
  return records.some(hasPendingAddOptions);
}

/**
 * A record with any add options it carries taken off, so a write never sends
 * them back: an artist record written with the options it was read with would
 * re-arm the actions that clearing them marked done.
 */
export function withoutAddOptions(resource: UpstreamResource): UpstreamResource {
  const { addOptions: _addOptions, ...rest } = resource;
  return rest as UpstreamResource;
}
