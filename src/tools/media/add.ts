import {
  addMediaPayload,
  type ConfigurationRecord,
  createRecord,
  type LookupCandidate,
  type QualityProfileRecord,
  readConfigurationRecords,
  readLookupCandidate,
  readQualityProfiles,
  readRecordResource,
} from "../../adapters/library/changes.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { MediaKindDefaults } from "../../config/environment.js";
import type { MediaDefaultSetting } from "../../config/media-kinds.js";
import type { UpstreamClient } from "../../http/client.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import type { MediaContext } from "./context.js";
import {
  type DeploymentProblem,
  deploymentError,
  type MediaError,
  mediaError,
  mediaErrorFor,
} from "./errors.js";
import { kindProfiles, type TitleKind } from "./kinds.js";
import { kindAdapter } from "./probe.js";
import { publishedText } from "./published-text.js";
import { chooseProfile, type RatedProfile, type Resolution, ratedOn } from "./resolution.js";
import type { AddInput, AddOutcome, AddResult } from "./schemas.js";

/** One kind's validated form, whose kind-specific options only its kind reads. */
export type AddRequest = AddInput;

/** Warned when an existing title's target resolution could not be read. */
const unreadResolutionWarning =
  "the resolution this title already targets could not be read, so none is reported";

function failed(...errors: readonly MediaError[]): AddResult {
  return { warnings: [], errors: [...errors] };
}

function succeeded(
  request: AddRequest,
  candidate: LookupCandidate,
  outcome: AddOutcome,
  resolution: Resolution | undefined,
  warnings: readonly string[] = [],
): AddResult {
  // Upstream text, published by `addTitle` alone, at the one exit every
  // outcome passes through.
  return {
    kind: request.kind,
    id: request.id,
    title: candidate.title,
    outcome,
    ...(resolution === undefined ? {} : { resolution }),
    warnings: [...warnings],
    errors: [],
  };
}

type Read<TValue> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: MediaError };

async function attempt<TValue>(
  kind: TitleKind,
  read: () => Promise<TValue>,
): Promise<Read<TValue>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    return { ok: false, error: mediaErrorFor(kind, error) };
  }
}

function readCandidate(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  id: number,
): Promise<Read<LookupCandidate | undefined>> {
  const route = kindProfiles[kind];
  return attempt(kind, () =>
    readLookupCandidate(adapter.client, route.application, route.lookup, id),
  );
}

function profileIdOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The resolution the profile an existing title has targets.
 *
 * The lookup already carries the library record's profile for a title in the
 * library; the record itself is read only where it does not. Any failure here
 * costs the result its resolution and nothing else, because the outcome —
 * already in the library — is known regardless.
 */
async function existingResolution(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  candidate: LookupCandidate,
  profiles: readonly QualityProfileRecord[] | undefined,
): Promise<{ readonly resolution: Resolution | undefined; readonly warnings: readonly string[] }> {
  const route = kindProfiles[kind];
  try {
    let profileId = profileIdOf(candidate.resource.qualityProfileId);
    if (profileId === undefined && candidate.existingId !== undefined) {
      const record = await readRecordResource(
        adapter.client,
        route.application,
        route.record,
        candidate.existingId,
      );
      profileId = profileIdOf(record.qualityProfileId);
    }
    const known = profiles ?? (await readQualityProfiles(adapter.client, route.application));
    const profile = known.find((candidateProfile) => candidateProfile.id === profileId);
    const resolution = profile === undefined ? undefined : route.qualityAxis(profile);
    return {
      resolution,
      warnings: profile === undefined ? [unreadResolutionWarning] : [],
    };
  } catch {
    return { resolution: undefined, warnings: [unreadResolutionWarning] };
  }
}

/** What each deployment setting is chosen as for a new title. */
interface SettingValues {
  readonly rootFolder: string;
  readonly qualityProfile: RatedProfile;
}

/** What one setting is chosen from, and where its problems are collected. */
interface SettingInput {
  /** The value the operator configured for this kind and setting, if any. */
  readonly configured: string | undefined;
  /** The resolution the call asked for, if any. */
  readonly resolution: Resolution | undefined;
  readonly folders: readonly ConfigurationRecord[];
  /** The kind's quality profiles, rated on its own axis. */
  readonly profiles: readonly RatedProfile[];
  readonly problems: DeploymentProblem[];
}

/**
 * How an add chooses each setting a kind may declare, in the order they are
 * chosen and their problems reported: root folder first.
 *
 * Keyed by every setting, as {@link SettingValues} is, so a setting declared
 * later fails to compile here until an add chooses it, rather than being read
 * from the environment and ignored.
 */
export type SettingChoosers = {
  readonly [TSetting in MediaDefaultSetting]: (
    input: SettingInput,
  ) => SettingValues[TSetting] | undefined;
};

/**
 * The settings a new title is added with, as chosen: exactly the ones its kind
 * declares. A setting the kind does not declare is not chosen, and the
 * candidate keeps its own.
 */
export type ChosenDefaults = {
  readonly [TSetting in MediaDefaultSetting]?: SettingValues[TSetting] | undefined;
};

/**
 * The configured root folder, else the instance's only one. A configured path
 * that names nothing is reported rather than replaced.
 */
function chooseRootFolder({ configured, folders, problems }: SettingInput): string | undefined {
  if (configured !== undefined) {
    const path = folders.find((folder) => folder.name === configured)?.name;
    if (path === undefined) {
      problems.push({ setting: "rootFolder", reason: "unknown" });
    }
    return path;
  }
  if (folders.length === 1) {
    const path = folders[0]?.name;
    if (path === undefined) {
      problems.push({ setting: "rootFolder", reason: "none" });
    }
    return path;
  }
  problems.push({ setting: "rootFolder", reason: folders.length === 0 ? "none" : "ambiguous" });
  return undefined;
}

/**
 * The profile a requested resolution chooses, else the configured one, else
 * the instance's only one. A configured name that names nothing is reported
 * whether or not the call asked for a resolution, so a stale setting is never
 * silently bypassed.
 */
function chooseQualityProfile({
  configured,
  resolution,
  profiles,
  problems,
}: SettingInput): RatedProfile | undefined {
  const named =
    configured === undefined
      ? undefined
      : profiles.find((profile) => profile.profile.name === configured);
  if (configured !== undefined && named === undefined) {
    problems.push({ setting: "qualityProfile", reason: "unknown" });
  }
  if (resolution !== undefined) {
    const chosen = chooseProfile(profiles, resolution, configured);
    if (chosen === undefined) {
      problems.push({ setting: "resolution" });
    }
    return chosen;
  }
  if (configured !== undefined) {
    return named;
  }
  if (profiles.length === 1) {
    return profiles[0];
  }
  problems.push({
    setting: "qualityProfile",
    reason: profiles.length === 0 ? "none" : "ambiguous",
  });
  return undefined;
}

const settingChoosers: SettingChoosers = {
  rootFolder: chooseRootFolder,
  qualityProfile: chooseQualityProfile,
};

/** The order settings are chosen in: the order of {@link settingChoosers}. */
const chooseOrder = Object.keys(settingChoosers) as MediaDefaultSetting[];

type DefaultsOutcome =
  | {
      readonly ok: true;
      readonly chosen: ChosenDefaults;
      /**
       * Every quality profile the instance has, which a result's resolution is
       * read from; absent where they could not be read for a kind that does not
       * choose one, whose result then reports no resolution.
       */
      readonly profiles: readonly QualityProfileRecord[] | undefined;
    }
  | { readonly ok: false; readonly errors: readonly MediaError[] };

/**
 * Reads what a kind's declared settings are chosen from and chooses them, and
 * nothing else: a setting the kind does not declare is neither read for nor
 * checked, so a default it does not need can never refuse its add.
 *
 * Names and paths are matched exactly as the operator wrote them. Every
 * problem is collected, in {@link chooseOrder}, so one call tells the operator
 * everything that has to change. The quality profiles are read whatever the
 * kind declares, because the resolution a result reports is read from them;
 * for a kind that does not choose one, that read is best-effort, and failing
 * it costs the result its resolution rather than the add.
 */
export async function chooseDefaults(
  client: UpstreamClient,
  kind: TitleKind,
  settings: readonly MediaDefaultSetting[],
  configured: MediaKindDefaults,
  resolution: Resolution | undefined,
): Promise<DefaultsOutcome> {
  const { application, qualityAxis } = kindProfiles[kind];
  const [folders, profiles] = await Promise.all([
    settings.includes("rootFolder")
      ? attempt(kind, () => readConfigurationRecords(client, application, "root_folder"))
      : noFolders,
    attempt(kind, () => readQualityProfiles(client, application)),
  ]);
  if (!folders.ok) {
    return { ok: false, errors: [folders.error] };
  }
  if (!profiles.ok && settings.includes("qualityProfile")) {
    return { ok: false, errors: [profiles.error] };
  }
  const known = profiles.ok ? profiles.value : undefined;
  const problems: DeploymentProblem[] = [];
  const rated = (known ?? []).map(ratedOn(qualityAxis));
  const input = (setting: MediaDefaultSetting): SettingInput => ({
    configured: configured[setting],
    resolution,
    folders: folders.value,
    profiles: rated,
    problems,
  });
  const chosen: ChosenDefaults = Object.fromEntries(
    chooseOrder
      .filter((setting) => settings.includes(setting))
      .map((setting) => [setting, settingChoosers[setting](input(setting))]),
  );
  if (problems.length > 0 || settings.some((setting) => chosen[setting] === undefined)) {
    return { ok: false, errors: problems.map((problem) => deploymentError(kind, problem)) };
  }
  return { ok: true, chosen, profiles: known };
}

/** No root folders, for a kind that declares none to choose. */
const noFolders: Read<readonly ConfigurationRecord[]> = { ok: true, value: [] };

/**
 * What became of a create the instance did not confirm.
 *
 * The candidate is read again: if it is now a library record, the outcome is
 * decided by whether the create can have acted. A refusal that proves nothing
 * happened means another call added the title in the meantime, so it was
 * already in the library; anything else — an answer that never arrived, or one
 * that confirmed nothing — leaves this call as the likeliest author, so it is
 * reported as added.
 *
 * Either way the resolution is read from the record the re-read found, never
 * taken from the profile this call chose: with the create unconfirmed, nothing
 * says that profile is the one the title now has, and a concurrent add may
 * well have used another.
 */
async function settleUnconfirmed(
  adapter: ApplicationAdapter,
  request: AddRequest,
  profiles: readonly QualityProfileRecord[] | undefined,
  failure: MediaError | undefined,
): Promise<AddResult> {
  const reread = await readCandidate(adapter, request.kind, request.id);
  const candidate = reread.ok ? reread.value : undefined;
  if (candidate?.existingId === undefined) {
    return failed(failure ?? mediaError(request.kind, "unexpected_response"));
  }
  const outcome =
    failure !== undefined && toolErrorProvesNoEffect(failure.code) ? "already_in_library" : "added";
  const existing = await existingResolution(adapter, request.kind, candidate, profiles);
  return succeeded(request, candidate, outcome, existing.resolution, existing.warnings);
}

/**
 * Adds one title, or reports that it is already in the library, publishing its
 * title through {@link publishedText} as `media_find` does, so the two tools
 * report one title identically. A title with nothing publishable left is
 * omitted: the outcome is what the caller acts on, and the title only
 * describes it.
 */
export async function addTitle(context: MediaContext, request: AddRequest): Promise<AddResult> {
  const { title: upstreamTitle, ...result } = await settleAdd(context, request);
  const title = upstreamTitle === undefined ? undefined : publishedText(context, upstreamTitle);
  return title === undefined ? result : { ...result, title };
}

/**
 * Decides one add, carrying the title exactly as the lookup reported it.
 *
 * The duplicate check runs first and on its own: a title already present is
 * reported without consulting any default and without sending anything, so
 * neither a stale default nor a resolution the title does not have can change
 * an existing record. Defaults are resolved against the instance only for a
 * title that is genuinely new, and a problem with them adds nothing.
 */
async function settleAdd(context: MediaContext, request: AddRequest): Promise<AddResult> {
  const kind = request.kind;
  const route = kindProfiles[kind];
  const served = await kindAdapter(context, kind);
  if (!served.ok) {
    return failed(served.error);
  }
  const adapter = served.adapter;

  const read = await readCandidate(adapter, kind, request.id);
  if (!read.ok) {
    return failed(read.error);
  }
  const candidate = read.value;
  if (candidate === undefined) {
    return failed(mediaError(kind, "not_found"));
  }
  if (candidate.existingId !== undefined) {
    const existing = await existingResolution(adapter, kind, candidate, undefined);
    return succeeded(
      request,
      candidate,
      "already_in_library",
      existing.resolution,
      existing.warnings,
    );
  }

  const defaults = await chooseDefaults(
    adapter.client,
    kind,
    route.settings,
    context.defaults[kind],
    request.resolution,
  );
  if (!defaults.ok) {
    return failed(...defaults.errors);
  }
  const { chosen, profiles } = defaults;
  const sentProfile = chosen.qualityProfile?.profile;

  const payload = addMediaPayload(route.application, candidate, {
    rootFolderPath: chosen.rootFolder,
    qualityProfileId: sentProfile?.id,
    // No tags: the ones the lookup proposed are kept, like every other
    // setting this toolset does not choose.
    ...route.addOptions(request),
    searchOnAdd: true,
  });
  let created: Awaited<ReturnType<typeof createRecord>>;
  try {
    created = await createRecord(adapter.client, route.record, payload);
  } catch (error) {
    const failure = mediaErrorFor(kind, error);
    return settleUnconfirmed(adapter, request, profiles, failure);
  }
  if (created === undefined) {
    return settleUnconfirmed(adapter, request, profiles, undefined);
  }
  // A confirmed create is described by the record the instance returned, and
  // that record's own profile is the one reported. It is the profile this call
  // sent unless the instance says otherwise.
  const createdProfileId = profileIdOf(created.qualityProfileId);
  const createdProfile =
    createdProfileId === undefined || createdProfileId === sentProfile?.id
      ? sentProfile
      : profiles?.find((profile) => profile.id === createdProfileId);
  return createdProfile === undefined
    ? succeeded(request, candidate, "added", undefined, [unreadResolutionWarning])
    : succeeded(request, candidate, "added", route.qualityAxis(createdProfile));
}
