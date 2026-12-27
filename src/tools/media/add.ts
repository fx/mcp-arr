import { searchCommandName, startSearchCommand } from "../../adapters/acquisition/commands.js";
import {
  addMediaPayload,
  type ConfigurationRecord,
  confirmedAddRecordId,
  confirmedAddTitleId,
  createChildRecord,
  createRecord,
  hasPendingAddOptions,
  isUsableId,
  type LookupCandidate,
  type QualityProfileRecord,
  readConfigurationRecords,
  readLookupCandidate,
  readQualityProfiles,
  readRecordResource,
  type UpstreamResource,
} from "../../adapters/library/changes.js";
import { canonicalMetadataId } from "../../adapters/library/model.js";
import type { LibraryTitle } from "../../adapters/library/titles.js";
import {
  type ChildAddParent,
  mediaApplicationProfiles,
  type TitleRecordKind,
} from "../../adapters/media-application.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { MediaKindDefaults } from "../../config/environment.js";
import type { MediaDefaultSetting } from "../../config/media-kinds.js";
import type { UpstreamClient } from "../../http/client.js";
import { isUpstreamError, UpstreamError } from "../../http/errors.js";
import {
  type AddDestination,
  isUnheld,
  runWithClaims,
  type TitleWrite,
  titleLockKey,
  type Unheld,
  unheld,
  withTitleWrite,
} from "../../state/title-locks.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import type { MediaContext } from "./context.js";
import { removalPending, reserveAlbumMembership, reserveMusicAdd } from "./downloads.js";
import {
  type DeploymentProblem,
  deploymentError,
  distinctErrors,
  type MediaError,
  mediaError,
  mediaErrorFor,
  stillRunningError,
  unconfirmedSearch,
  waitForChange,
} from "./errors.js";
import { type KindProfile, profileForKind, type TitleKind } from "./kinds.js";
import { kindAdapter } from "./probe.js";
import { publishedText } from "./published-text.js";
import {
  chooseProfile,
  type RatedProfile,
  type Resolution,
  ratedOn,
  resolutions,
} from "./resolution.js";
import type { AddInput, AddOutcome, AddResult } from "./schemas.js";
import { isSearchedAgain } from "./search-again.js";
import { canPublishTitleId } from "./titles.js";
import type { TitleId } from "./units.js";

/** One kind's validated form, whose kind-specific options only its kind reads. */
export type AddRequest = AddInput;

/** The resolution a call asked for, where its kind's form accepts one. */
function requestedResolution(request: AddRequest): Resolution | undefined {
  return "resolution" in request ? request.resolution : undefined;
}

/** Warned when an existing-title add sends a record under a title the application does not monitor. */
const unsearchedParentWarning =
  "its artist is not monitored, so no search for it runs until the artist is";
const unmonitoredParentWarning = `${unsearchedParentWarning}, and it has to be searched for again then`;

/** Warned when an album create was refused as a conflict, yet the library holds the album now. */
const refusedAlbumWarning =
  "this call may have added the album's artist or removed an import-list exclusion";

/** Warned when a record was monitored but the search for it could not be started. */
const searchNotStartedWarning = "it is now monitored, but the search for it could not be started";

/** Monitoring was verified, but the search command may have taken effect. */
const unconfirmedSearchWarning =
  "it is now monitored, but the search for it could not be confirmed";

/** A repeated add starts no search once the album is monitored, and media_search_again skips some. */
const operatorSearch =
  "Ask this server's operator to check the album and start a search for it in the application if it needs one.";

/** After a monitoring request that failed without proving it did nothing, and was not seen to work. */
const unknownMonitoring = {
  recoverable: false,
  remediation:
    "The album may still become monitored, and no search was started. Ask this server's operator to check the album.",
} as const;

/** After a create that may have taken effect, where the title was not found afterwards. */
const unknownAdd = {
  recoverable: false,
  remediation:
    "What this add did is unknown. Do not repeat it: ask this server's operator to check what it did.",
} as const;

/**
 * An album can have left the library again since it was monitored, and
 * media_status counts it as missing exactly where media_search_again searches for it.
 */
const checkStatus =
  "check media_status: if the album is not in the library, add it again; if it counts as missing, use media_search_again; if it does not count as missing although files are missing, ask this server's operator to check why.";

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
    title: profileForKind(request.kind).identity.titleOfCandidate(candidate),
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
  id: TitleId,
): Promise<Read<LookupCandidate | undefined>> {
  const route = profileForKind(kind);
  return attempt(kind, () =>
    readLookupCandidate(adapter.client, route.application, route.lookup, id),
  );
}

/** The title the library holds under this id, where the application can be asked for one. */
function readHeldTitle(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  id: TitleId,
): Promise<Read<UpstreamResource | undefined>> {
  const { application } = profileForKind(kind);
  return attempt(kind, async () =>
    mediaApplicationProfiles[application].findTitle?.(adapter.client, application, id),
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
  const route = profileForKind(kind);
  const axis = route.qualityAxis;
  if (axis === undefined) {
    // A kind with no quality axis reports no resolution, and nothing is missing.
    return { resolution: undefined, warnings: [] };
  }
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
    const known =
      profiles ?? (await readQualityProfiles(adapter.client, route.application)).profiles;
    const profile = known.find((candidateProfile) => candidateProfile.id === profileId);
    const resolution = profile === undefined ? undefined : axis(profile);
    return {
      resolution,
      warnings: profile === undefined ? [unreadResolutionWarning] : [],
    };
  } catch {
    return { resolution: undefined, warnings: [unreadResolutionWarning] };
  }
}

/**
 * A create after which the title was not found. It may still be running, and
 * another add that does not find the title either would send a second one: only
 * a failure that proves this one did nothing keeps its own advice.
 */
function unconfirmedCreate(kind: TitleKind, failure: MediaError | undefined): AddResult {
  return failed(
    failure !== undefined && toolErrorProvesNoEffect(failure.code)
      ? failure
      : { ...(failure ?? mediaError(kind, "unexpected_response")), ...unknownAdd },
  );
}

/** What each deployment setting is chosen as for a new title. */
interface SettingValues {
  readonly rootFolder: string;
  readonly qualityProfile: RatedProfile;
  readonly metadataProfile: ConfigurationRecord;
}

/**
 * Why a setting was not chosen: the operator's configuration does not decide
 * it, or the instance's answer left out what the choice rests on, which no
 * change to that configuration would mend.
 */
type SettingProblem = DeploymentProblem | "not_known";

/** What one setting is chosen from, and where its problems are collected. */
interface SettingInput {
  /** The value the operator configured for this kind and setting, if any. */
  readonly configured: string | undefined;
  /** The resolution the call asked for, if any. */
  readonly resolution: Resolution | undefined;
  readonly folders: readonly ConfigurationRecord[];
  /** The kind's quality profiles, rated on its own axis. */
  readonly profiles: readonly RatedProfile[];
  /** The ones it answered with no usable id, which a choice may rest on but never take. */
  readonly unidentifiedProfiles: readonly RatedProfile[];
  /** The instance's metadata profiles, and of them those the kind defaults to. */
  readonly metadataProfiles: readonly ConfigurationRecord[];
  readonly metadataDefaults: readonly ConfigurationRecord[];
  readonly problems: SettingProblem[];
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
 * that names nothing is reported rather than replaced, and a folder that
 * reports no path leaves the choice it bears on not known.
 */
function chooseRootFolder({ configured, folders, problems }: SettingInput): string | undefined {
  if (configured !== undefined) {
    const path = folders.find((folder) => folder.name === configured)?.name;
    if (path === undefined) {
      problems.push(
        folders.some((folder) => folder.name === undefined)
          ? "not_known"
          : { setting: "rootFolder", reason: "unknown" },
      );
    }
    return path;
  }
  if (folders.length === 1) {
    const path = folders[0]?.name;
    if (path === undefined) {
      problems.push("not_known");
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
 *
 * A choice that rests on what the instance's answer left out is not known: a
 * configured name while a profile reports none, or only one with no usable id
 * has it; an only profile beside one with no usable id; and a resolution such
 * a profile is nearest to, ties for, or may be nearest to, as its own cannot be
 * told. A configured profile wins a tie by itself, and one that has the
 * resolution asked for wins whatever they say.
 */
function chooseQualityProfile({
  configured,
  resolution,
  profiles,
  unidentifiedProfiles,
  problems,
}: SettingInput): RatedProfile | undefined {
  const every = [...profiles, ...unidentifiedProfiles];
  const named =
    configured === undefined
      ? undefined
      : profiles.find((profile) => profile.profile.name === configured);
  if (configured !== undefined && named === undefined) {
    if (every.some(({ profile }) => profile.name === undefined || profile.name === configured)) {
      problems.push("not_known");
      return undefined;
    }
    problems.push({ setting: "qualityProfile", reason: "unknown" });
  }
  if (resolution !== undefined) {
    const chosen = chooseProfile(every, resolution, configured);
    if (
      named?.resolution !== resolution &&
      unidentifiedProfiles.some(
        (rated) =>
          rated.resolution === undefined ||
          (chosen !== named && rated.resolution === chosen?.resolution),
      )
    ) {
      problems.push("not_known");
      return undefined;
    }
    if (chosen === undefined) {
      problems.push({ setting: "resolution" });
    }
    return chosen;
  }
  if (configured !== undefined) {
    return named;
  }
  if (unidentifiedProfiles.length > 0 && profiles.length <= 1) {
    problems.push("not_known");
    return undefined;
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

/**
 * The configured metadata profile, else the one the kind defaults to among the
 * instance's. A configured name that names nothing is reported rather than
 * replaced.
 *
 * Every choice here is by name, the default one included, since the reserved
 * empty profile is told by its name. So where a profile reports no name, a
 * name that was not found, or a default other than several named ones, is not
 * known, and neither is a chosen profile whose identifier no profile can have.
 */
function chooseMetadataProfile({
  configured,
  metadataProfiles,
  metadataDefaults,
  problems,
}: SettingInput): ConfigurationRecord | undefined {
  const allNamed = metadataProfiles.every((profile) => profile.name !== undefined);
  const chosen =
    configured !== undefined
      ? metadataProfiles.find((profile) => profile.name === configured)
      : metadataDefaults.length === 1
        ? metadataDefaults[0]
        : undefined;
  if (chosen?.name !== undefined && isUsableId(chosen.id)) {
    return chosen;
  }
  const several =
    configured === undefined &&
    metadataDefaults.filter((profile) => profile.name !== undefined).length > 1;
  if (chosen !== undefined || (!allNamed && !several)) {
    problems.push("not_known");
    return undefined;
  }
  if (configured !== undefined) {
    problems.push({ setting: "metadataProfile", reason: "unknown" });
    return undefined;
  }
  problems.push({
    setting: "metadataProfile",
    reason: metadataDefaults.length === 0 ? "none" : "ambiguous",
  });
  return undefined;
}

const settingChoosers: SettingChoosers = {
  rootFolder: chooseRootFolder,
  qualityProfile: chooseQualityProfile,
  metadataProfile: chooseMetadataProfile,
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
  const declared = profileForKind(kind);
  const { application, qualityAxis } = declared;
  const [folders, profiles, metadataProfiles] = await Promise.all([
    settings.includes("rootFolder")
      ? attempt(kind, () => readConfigurationRecords(client, application, "root_folder"))
      : noFolders,
    attempt(kind, () => readQualityProfiles(client, application)),
    settings.includes("metadataProfile")
      ? attempt(kind, () => readConfigurationRecords(client, application, "metadata_profile"))
      : noFolders,
  ]);
  if (!folders.ok) {
    return { ok: false, errors: [folders.error] };
  }
  if (!metadataProfiles.ok) {
    return { ok: false, errors: [metadataProfiles.error] };
  }
  if (!profiles.ok && settings.includes("qualityProfile")) {
    return { ok: false, errors: [profiles.error] };
  }
  const known = profiles.ok ? profiles.value.profiles : undefined;
  const problems: SettingProblem[] = [];
  // A kind with no quality axis rates every profile as having no resolution.
  const rate = ratedOn(qualityAxis ?? (() => undefined));
  const rated = (known ?? []).map(rate);
  const unidentified = profiles.ok ? profiles.value.unidentified.map(rate) : [];
  const input = (setting: MediaDefaultSetting): SettingInput => ({
    configured: configured[setting],
    resolution,
    folders: folders.value,
    profiles: rated,
    unidentifiedProfiles: unidentified,
    metadataProfiles: metadataProfiles.value,
    metadataDefaults: declared.metadataProfiles?.(metadataProfiles.value) ?? [],
    problems,
  });
  const chosen: ChosenDefaults = Object.fromEntries(
    chooseOrder
      .filter((setting) => settings.includes(setting))
      .map((setting) => [setting, settingChoosers[setting](input(setting))]),
  );
  if (problems.length > 0 || settings.some((setting) => chosen[setting] === undefined)) {
    // The one thing missing may be a profile that the same add would find among
    // those just read with a resolution one of them has, or without any.
    const finds = (other: Resolution | undefined): boolean => {
      const unmet: SettingProblem[] = [];
      const profile = chooseQualityProfile({
        ...input("qualityProfile"),
        resolution: other,
        problems: unmet,
      });
      return profile !== undefined && unmet.length === 0;
    };
    let otherForm: string | undefined;
    if (
      qualityAxis !== undefined &&
      problems.length === 1 &&
      settings.every((setting) => setting === "qualityProfile" || chosen[setting] !== undefined)
    ) {
      if (resolution !== undefined) {
        otherForm = finds(undefined) ? "without a resolution" : undefined;
      } else {
        const found = resolutions.filter(
          (other) => rated.some((profile) => profile.resolution === other) && finds(other),
        );
        otherForm = found.length > 0 ? `with resolution ${found.join(" or ")}` : undefined;
      }
    }
    const errors = problems.map((problem) =>
      problem === "not_known"
        ? mediaError(kind, "unexpected_response")
        : deploymentError(kind, problem, otherForm),
    );
    return { ok: false, errors: distinctErrors(errors) };
  }
  return { ok: true, chosen, profiles: known };
}

/** No root folders or metadata profiles, for a kind that declares none to choose. */
const noFolders: Read<readonly ConfigurationRecord[]> = { ok: true, value: [] };

/**
 * What became of a create the instance did not confirm.
 *
 * The candidate is read again: if it is now a library record, the outcome is
 * decided by whether the create can have acted. A refusal that proves nothing
 * happened, a conflict among them, means the title was added by something else,
 * so it was already in the library; anything else — an answer that never
 * arrived, or one that confirmed nothing — leaves this call as the likeliest
 * author, so it is reported as added.
 *
 * The lookup misses a title the library holds under another id than the one
 * asked for, as it does a merged artist. After a conflict the library itself is
 * asked too, and the title is described by the candidate this call sent.
 *
 * Either way the resolution is read from the record the re-read found, never
 * taken from the profile this call chose: with the create unconfirmed, nothing
 * says that profile is the one the title now has, and a concurrent add may
 * well have used another.
 */
async function settleUnconfirmed(
  adapter: ApplicationAdapter,
  request: AddRequest,
  sent: LookupCandidate,
  profiles: readonly QualityProfileRecord[] | undefined,
  failure: MediaError | undefined,
): Promise<AddResult> {
  const reread = await readCandidate(adapter, request.kind, request.id);
  let candidate = reread.ok ? reread.value : undefined;
  if (candidate?.existingId === undefined && failure?.code === "conflict") {
    const held = await readHeldTitle(adapter, request.kind, request.id);
    candidate = held.ok && held.value ? { ...sent, existingId: held.value.id } : undefined;
  }
  if (candidate?.existingId === undefined) {
    return unconfirmedCreate(request.kind, failure);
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
  if (!canPublishTitleId(context, request.id)) {
    return failed(mediaError(request.kind, "invalid_input"));
  }
  const { title: upstreamTitle, ...result } = await withTitleWrite(context.titleLocks, (write) =>
    settleAdd(context, request, write),
  );
  const title = upstreamTitle === undefined ? undefined : publishedText(context, upstreamTitle);
  return title === undefined ? result : { ...result, title };
}

/**
 * Decides one add, carrying the title exactly as the lookup reported it.
 *
 * Where the application keeps an added title's pending add actions on its
 * record, every add runs under the claim of the title it creates or files
 * under, and decides whether that title exists only once it holds it: two
 * overlapping adds of one new title, or of two records below it, then never
 * both find it absent.
 */
async function settleAdd(
  context: MediaContext,
  request: AddRequest,
  write: TitleWrite,
): Promise<AddResult> {
  const route = profileForKind(request.kind);
  const served = await kindAdapter(context, request.kind);
  if (!served.ok) {
    return failed(served.error);
  }
  const adapter = served.adapter;
  if (route.add.as === "child") {
    return addChild(context, adapter, request, route.add.parent, write);
  }
  if (!mediaApplicationProfiles[route.application].pendingAddOptions) {
    return addTitleRecord(context, adapter, request);
  }
  const key = titleLockKey(route.add.record, request.id);
  return context.titleLocks.run(key, async () =>
    write.overlapsFileDeletion(key)
      ? folderConflict(request.kind)
      : addTitleRecord(context, adapter, request, write),
  );
}

/** The read failure that kept the search from being sent, with what is safe to do next. */
function skippedSearch(
  error: MediaError,
  advice: Pick<MediaError, "recoverable" | "remediation">,
): AddResult {
  return {
    errors: [{ ...error, ...advice }],
    warnings: ["Monitoring may have changed, but no search was started."],
  };
}

/**
 * What to do about an album that is monitored but was not searched for. No
 * search was started, so one can be once what stopped the reading is over.
 */
function searchLater(
  error: MediaError,
  gone: boolean,
): Pick<MediaError, "recoverable" | "remediation"> {
  if (gone || (error.code === "conflict" && error.remediation !== waitForChange)) {
    return {
      recoverable: true,
      remediation: `The album or its artist changed, and no search was started, so ${checkStatus}`,
    };
  }
  if (!error.recoverable) {
    return { recoverable: false, remediation: `${error.remediation} Then ${checkStatus}` };
  }
  // The one change these reads can find unfinished is the artist's own setup.
  const wait =
    error.remediation === waitForChange
      ? "Wait until the application has finished setting up the artist"
      : "Wait";
  return {
    recoverable: true,
    remediation: `No search was started. ${wait}, then ${checkStatus}`,
  };
}

/** What to do where the application refused the search, which proves that none was started. */
function refusedSearch(
  refusal: MediaError,
  found: boolean,
): Pick<MediaError, "recoverable" | "remediation"> {
  // A rate limit is the one refusal that ends by itself.
  if (refusal.code !== "rate_limit") {
    return { recoverable: false, remediation: `${refusal.remediation} ${operatorSearch}` };
  }
  return found
    ? {
        recoverable: true,
        remediation:
          "Wait for the rate limit to clear, then use media_search_again to start the search.",
      }
    : { recoverable: false, remediation: operatorSearch };
}

function albumFileConflict(kind: TitleKind): AddResult {
  return failed({
    ...mediaError(kind, "conflict"),
    message: "A concurrent removal may still be deleting album files at this destination.",
    remediation: "Wait for file deletion to finish before retrying the add.",
  });
}

function folderConflict(kind: TitleKind): AddResult {
  return failed({
    ...mediaError(kind, "conflict"),
    message: "A concurrent removal may still be deleting this folder.",
    remediation: "Wait for folder deletion to finish before retrying the add.",
  });
}

/**
 * Why a create failed. A 409 is a record the database refused: a title's proves
 * that nothing was added, an album's only that the album was not, since its
 * artist may have been added, or an import-list exclusion removed, first.
 */
function createFailure(kind: TitleKind, error: unknown): MediaError {
  if (!isUpstreamError(error) || error.status !== 409) return mediaErrorFor(kind, error);
  const { add, plural } = profileForKind(kind);
  const refused = `the source of ${plural} reported a conflict`;
  return {
    ...mediaError(kind, "conflict"),
    ...(add.as === "child"
      ? {
          message: `${refused}; this call did not add the album, but it may have added its artist or removed an import-list exclusion`,
          remediation:
            "Find the album and its artist again, and retry only if the album is not in the library. If the retry is refused as well, ask this server's operator to refresh the artist.",
        }
      : {
          message: `${refused}, and this call added nothing`,
          remediation:
            "Find the title again to check whether it is already in the library, then retry if it is not.",
        }),
  };
}

/**
 * Adds a title that is a title record of its own.
 *
 * The duplicate check runs first and on its own: a title already present is
 * reported without consulting any default and without sending anything, so
 * neither a stale default nor a resolution the title does not have can change
 * an existing record. Where the application can be asked for a title by its
 * metadata id, it is, since its lookup marks one held only under the spelling
 * it was asked with. Defaults are resolved against the instance only for a
 * title that is genuinely new, and a problem with them adds nothing.
 */
async function addTitleRecord(
  context: MediaContext,
  adapter: ApplicationAdapter,
  request: AddRequest,
  write?: TitleWrite,
): Promise<AddResult> {
  const kind = request.kind;
  const route = profileForKind(kind);

  const read = await readCandidate(adapter, kind, request.id);
  if (!read.ok) {
    return failed(read.error);
  }
  const candidate = read.value;
  if (candidate === undefined) {
    return failed(mediaError(kind, "not_found"));
  }
  const found =
    candidate.existingId !== undefined ? undefined : await readHeldTitle(adapter, kind, request.id);
  if (found !== undefined && !found.ok) {
    return failed(found.error);
  }
  if (candidate.existingId !== undefined || found?.value !== undefined) {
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
    requestedResolution(request),
  );
  if (!defaults.ok) {
    return failed(...defaults.errors);
  }
  const { chosen, profiles } = defaults;
  const sentProfile = chosen.qualityProfile?.profile;

  const payload = addMediaPayload(route.application, candidate, {
    rootFolderPath: chosen.rootFolder,
    qualityProfileId: sentProfile?.id,
    metadataProfileId: chosen.metadataProfile?.id,
    // No tags: the ones the lookup proposed are kept, like every other
    // setting this toolset does not choose.
    ...route.addOptions(request),
    searchOnAdd: true,
  });
  const record = titleRecordOfAdd(route);
  const conflict =
    write &&
    reserveMusicAdd(context.claims, adapter, write, {
      artistKey: titleLockKey(record, request.id),
      path: candidate.resource.path,
      root: chosen.rootFolder,
    });
  if (typeof conflict === "object") return failed(conflict);
  if (conflict) return conflict === "files" ? albumFileConflict(kind) : folderConflict(kind);
  let created: Awaited<ReturnType<typeof createRecord>>;
  try {
    created = await createRecord(adapter.client, record, payload);
  } catch (error) {
    const failure = createFailure(kind, error);
    if (toolErrorProvesNoEffect(failure.code)) write?.cancelAdd();
    return settleUnconfirmed(adapter, request, candidate, profiles, failure);
  }
  if (created === undefined) {
    return settleUnconfirmed(adapter, request, candidate, profiles, undefined);
  }
  write?.confirmAdd(
    confirmedAddTitleId(mediaApplicationProfiles[route.application], created, candidate),
  );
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
    : succeeded(request, candidate, "added", route.qualityAxis?.(createdProfile));
}

/** The title record a title-record add creates. */
function titleRecordOfAdd(route: KindProfile) {
  if (route.add.as !== "title") {
    throw new Error("only a title-record add creates a title record");
  }
  return route.add.record;
}

/** The metadata identifier of the title a child candidate nests, where it names one. */
export function parentIdOf(route: KindProfile, candidate: LookupCandidate): string | undefined {
  const child = mediaApplicationProfiles[route.application].childAdd;
  const nested = child === undefined ? undefined : candidate.resource[child.parentResource];
  const id =
    typeof nested === "object" && nested !== null && child !== undefined
      ? (nested as Readonly<Record<string, unknown>>)[child.parentMetadataIdField]
      : undefined;
  return typeof id === "string" && id.trim() !== "" ? id : undefined;
}

/**
 * Adds a record below a title — an album — under the claim of the title it is
 * filed under, read from the lookup first and confirmed under the claim: a
 * candidate that names another title by then takes that title's claim once
 * more, and one that moves again is refused rather than chased.
 */
async function addChild(
  context: MediaContext,
  adapter: ApplicationAdapter,
  request: AddRequest,
  parent: TitleRecordKind,
  write: TitleWrite,
): Promise<AddResult> {
  const kind = request.kind;
  const route = profileForKind(kind);
  const first = await readCandidate(adapter, kind, request.id);
  if (!first.ok) {
    return failed(first.error);
  }
  const key = titleLockKey(kind, request.id);
  const initial = first.value === undefined ? undefined : parentIdOf(route, first.value);
  if (initial !== undefined) write.rememberParent(key, initial);
  const keys = initial === undefined ? [] : [titleLockKey(parent, initial)];
  const run = await runWithClaims(context.titleLocks, keys, async (held) => {
    const read = await readCandidate(adapter, kind, request.id);
    if (!read.ok) {
      return failed(read.error);
    }
    const candidate = read.value;
    if (candidate === undefined) {
      return failed(mediaError(kind, "not_found"));
    }
    const parentId = parentIdOf(route, candidate);
    if (parentId === undefined) {
      return failed(mediaError(kind, "unexpected_response"));
    }
    write.rememberParent(key, parentId);
    const missing = unheld(held, [titleLockKey(parent, parentId)]);
    return missing ?? decideChild(context, adapter, request, candidate, parentId, held, write);
  });
  return isUnheld(run) ? failed(mediaError(kind, "conflict")) : run;
}

/**
 * Decides an add of a record below a title, holding that title's claim.
 *
 * What the application holds of the record decides it: monitored, and it is
 * already in the library; unmonitored, and it is monitored and searched for;
 * none, and it is created, under the title as its own record reads where the
 * library holds the title, or with the title, with the kind's defaults, where
 * it does not. A record the library already holds is written under the title
 * it is filed under, whatever title the lookup now names, so that title's
 * claim is taken too before anything is decided. Under a title the library
 * holds, nothing is sent until that
 * title has finished applying its own add, whose pending actions would undo
 * what this call did, and no default is consulted.
 */
async function decideChild(
  context: MediaContext,
  adapter: ApplicationAdapter,
  request: AddRequest,
  candidate: LookupCandidate,
  parentId: string,
  held: readonly string[],
  write: TitleWrite,
): Promise<AddResult | Unheld> {
  const kind = request.kind;
  const route = profileForKind(kind);
  const application = mediaApplicationProfiles[route.application];
  const childAdd = application.childAdd;
  const findTitle = application.findTitle;
  if (childAdd === undefined || findTitle === undefined || route.add.as !== "child") {
    return failed(mediaError(kind, "unsupported_capability"));
  }
  const parentKind = route.add.parent;
  const client = adapter.client;

  const key = titleLockKey(kind, request.id);
  const pending = removalPending(context.claims, key);
  if (pending) return failed(pending);
  const record = await attempt(kind, () => readChild(adapter, request, candidate));
  if (write.overlapsFileDeletion(key)) return albumFileConflict(kind);
  if (!record.ok) {
    return failed(record.error);
  }
  const stored = record.value;
  if (stored === undefined && candidate.existingId !== undefined) {
    // The lookup holds a record the library cannot be read for: nothing is
    // created beside it.
    return failed(mediaError(kind, "unexpected_response"));
  }
  if (stored !== undefined) {
    // A held record is decided under the title it is filed under, whose claim
    // and settled state decide it, not the one the lookup names.
    const filed = stored.record.parent;
    if (filed?.externalId === undefined) {
      return failed(mediaError(kind, "unexpected_response"));
    }
    write.rememberParent(key, filed.externalId);
    const filedKey = titleLockKey(parentKind, filed.externalId);
    const missing = unheld(held, [filedKey]);
    if (missing !== undefined) {
      return missing;
    }
    if (write.overlapsFileDeletion(filedKey)) return folderConflict(kind);
    const local = route.units.claimKey(stored.record.id);
    const check = reserveAlbumMembership(context.claims, local);
    if (check.error) return failed(check.error);
    try {
      if (stored.held) {
        return succeeded(request, candidate, "already_in_library", undefined);
      }
      const title = await settledTitle(adapter, kind, parentKind, filed.id, filed.externalId);
      if ("error" in title) return failed(title.error);
      return await monitorChild(context, adapter, request, candidate, stored.record, write, {
        albumKey: key,
        albumId: stored.record.id,
        artistKey: filedKey,
        artistId: filed.id,
        createsArtist: false,
        path: title.resource.path,
      });
    } finally {
      check.release();
    }
  }

  if (write.overlapsFileDeletion(titleLockKey(parentKind, parentId))) return folderConflict(kind);
  const found = await attempt(kind, () => findTitle(client, route.application, parentId));
  if (!found.ok) {
    return failed(found.error);
  }
  const parentRecord = found.value;
  if (parentRecord === undefined) {
    return createChild(context, adapter, request, candidate, write, { status: "new", parentId });
  }
  const title = await settledTitle(adapter, kind, parentKind, parentRecord.id, parentId);
  return "error" in title
    ? failed(title.error)
    : createChild(context, adapter, request, candidate, write, {
        status: "existing",
        parentId,
        resource: title.resource,
        warnings: title.warnings,
      });
}

/**
 * A title the library holds, read by its own id — the record the
 * settled-artist guard reads, and the one an add under it sends — once it has
 * finished applying its own add and names the metadata id it is claimed by.
 */
export async function settledTitle(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  titleKind: TitleRecordKind,
  id: number,
  metadataId: string,
): Promise<
  | { readonly resource: UpstreamResource; readonly warnings: readonly string[] }
  | { readonly error: MediaError; readonly missing?: boolean }
> {
  const route = profileForKind(kind);
  const field = mediaApplicationProfiles[route.application].childAdd?.parentMetadataIdField;
  let title: UpstreamResource;
  try {
    title = await readRecordResource(adapter.client, route.application, titleKind, id);
  } catch (error) {
    return {
      error: mediaErrorFor(kind, error),
      missing: isUpstreamError(error) && error.kind === "not-found",
    };
  }
  const stored = field === undefined ? undefined : title[field];
  if (title.id <= 0 || typeof stored !== "string" || !stored.trim()) {
    return { error: mediaError(kind, "unexpected_response") };
  }
  if (title.id !== id || canonicalMetadataId(stored) !== canonicalMetadataId(metadataId)) {
    return { error: mediaError(kind, "conflict") };
  }
  if (hasPendingAddOptions(title)) {
    return { error: stillRunningError(kind) };
  }
  return {
    resource: title,
    warnings: title.monitored === false ? [unmonitoredParentWarning] : [],
  };
}

/**
 * The record of a child title the library holds, read under its id as the
 * source spells it, which the read asks for in its canonical form too, and
 * whether the kind counts it as held, which a record that does not say
 * refuses. So does one whose id no record has: it could be neither monitored
 * nor searched for, and shows nothing of a create whose answer was lost.
 */
async function readChild(
  adapter: ApplicationAdapter,
  request: AddRequest,
  candidate: LookupCandidate,
): Promise<{ readonly record: LibraryTitle; readonly held: boolean } | undefined> {
  const { application, library, record: operation } = profileForKind(request.kind);
  const record = await library.read(adapter.client, String(candidate.metadataId));
  if (record !== undefined && !isUsableId(record.id)) {
    throw new UpstreamError("unexpected-response", { application, operation });
  }
  return record === undefined ? undefined : { record, held: library.held(record) };
}

/** Where an added record is filed: under a title the library holds, or with a new one. */
type ChildParent =
  | { readonly status: "new"; readonly parentId: string }
  | {
      readonly status: "existing";
      readonly parentId: string;
      readonly resource: UpstreamResource;
      readonly warnings: readonly string[];
    };

/**
 * Creates the record, with its new title and the kind's defaults, or under the
 * title the library holds as its record reads, consulting no default.
 */
async function createChild(
  context: MediaContext,
  adapter: ApplicationAdapter,
  request: AddRequest,
  candidate: LookupCandidate,
  write: TitleWrite,
  parent: ChildParent,
): Promise<AddResult> {
  const kind = request.kind;
  const route = profileForKind(kind);
  const childAdd = mediaApplicationProfiles[route.application].childAdd;
  if (childAdd === undefined) {
    return failed(mediaError(kind, "unsupported_capability"));
  }
  let chosen: ChosenDefaults = {};
  if (parent.status === "new") {
    const defaults = await chooseDefaults(
      adapter.client,
      kind,
      route.settings,
      context.defaults[kind],
      undefined,
    );
    if (!defaults.ok) {
      return failed(...defaults.errors);
    }
    chosen = defaults.chosen;
  }
  const nested = candidate.resource[childAdd.parentResource];
  const destination: ChildAddParent =
    parent.status === "existing"
      ? { status: "existing", resource: parent.resource }
      : {
          status: "new",
          resource:
            typeof nested === "object" && nested !== null
              ? (nested as Readonly<Record<string, unknown>>)
              : {},
        };
  const payload = childAdd.payload(candidate, destination, {
    rootFolderPath: chosen.rootFolder,
    qualityProfileId: chosen.qualityProfile?.profile.id,
    metadataProfileId: chosen.metadataProfile?.id,
    ...route.addOptions(request),
    searchOnAdd: true,
  });
  const warnings = parent.status === "existing" ? parent.warnings : [];
  const conflict = reserveMusicAdd(context.claims, adapter, write, {
    artistKey: titleLockKey(
      mediaApplicationProfiles[route.application].record.kind,
      parent.parentId,
    ),
    artistId: parent.status === "existing" ? parent.resource.id : undefined,
    albumKey: titleLockKey(childAdd.kind, request.id),
    createsArtist: parent.status === "new",
    path: destination.resource.path,
    root: chosen.rootFolder,
  });
  if (typeof conflict === "object") return failed(conflict);
  if (conflict) return conflict === "files" ? albumFileConflict(kind) : folderConflict(kind);
  try {
    const created = await createChildRecord(adapter.client, childAdd.kind, payload);
    if (created !== undefined) {
      write.confirmAdd(
        confirmedAddTitleId(
          mediaApplicationProfiles[route.application],
          created,
          candidate,
          destination,
        ),
        confirmedAddRecordId(created, candidate, childAdd.metadataIdField),
      );
      return succeeded(request, candidate, "added", undefined, warnings);
    }
    return settleChild(adapter, request, candidate, undefined, warnings);
  } catch (error) {
    const failure = createFailure(kind, error);
    // A conflict leaves open whether the artist was added, so the destination
    // stays reserved.
    if (failure.code !== "conflict" && toolErrorProvesNoEffect(failure.code)) write.cancelAdd();
    return settleChild(adapter, request, candidate, failure, warnings);
  }
}

/**
 * What became of a create of a record below a title that the instance did not
 * confirm, decided as {@link settleUnconfirmed} decides a title's: by whether
 * the library holds the record now. A conflict proves that this call did not
 * create the record, though not that it left the title alone, which the result
 * warns of.
 */
async function settleChild(
  adapter: ApplicationAdapter,
  request: AddRequest,
  candidate: LookupCandidate,
  failure: MediaError | undefined,
  warnings: readonly string[],
): Promise<AddResult> {
  const reread = await attempt(request.kind, () => readChild(adapter, request, candidate));
  const held = reread.ok && reread.value?.held === true;
  if (!held) {
    return unconfirmedCreate(request.kind, failure);
  }
  if (failure === undefined || !toolErrorProvesNoEffect(failure.code)) {
    return succeeded(request, candidate, "added", undefined, warnings);
  }
  return succeeded(
    request,
    candidate,
    "already_in_library",
    undefined,
    failure.code === "conflict" ? [refusedAlbumWarning] : [],
  );
}

/** Whether media_search_again would search for a record as it was just read. */
async function reachedAgain(
  { clock }: MediaContext,
  { client }: ApplicationAdapter,
  kind: TitleKind,
  record: LibraryTitle,
): Promise<boolean> {
  const units = await attempt(kind, () => profileForKind(kind).units.read(client, record));
  return units.ok && units.value.some((unit) => isSearchedAgain(unit, clock.now(), false));
}

/**
 * Monitors a record the application holds unmonitored and searches for it,
 * changing nothing else. Once it is monitored it is in the library, so a
 * search that could not be started fails the call partly, and the error says
 * whether it can be started again.
 */
async function monitorChild(
  context: MediaContext,
  adapter: ApplicationAdapter,
  request: AddRequest,
  candidate: LookupCandidate,
  record: LibraryTitle,
  write: TitleWrite,
  destination: AddDestination,
): Promise<AddResult> {
  const kind = request.kind;
  const route = profileForKind(kind);
  const monitoring = mediaApplicationProfiles[route.application].childMonitoring;
  const search = route.units.search([record.id]);
  const name = searchCommandName(route.application, search.target);
  if (monitoring === undefined || name === undefined || route.add.as !== "child") {
    return failed(mediaError(kind, "unsupported_capability"));
  }
  // Without the original folder we could never verify the search destination.
  if (typeof destination.path !== "string" || !destination.path.trim()) {
    return failed(mediaError(kind, "unexpected_response"));
  }
  // A local album may have moved even while we awaited its artist.
  // Its id protects both monitoring and search through any reassignment.
  const conflict = reserveMusicAdd(context.claims, adapter, write, destination);
  if (typeof conflict === "object") return failed(conflict);
  if (conflict) return conflict === "files" ? albumFileConflict(kind) : folderConflict(kind);
  let failure: MediaError | undefined;
  try {
    await adapter.client.put(monitoring.route, monitoring.body([record.id], true));
  } catch (error) {
    failure = mediaErrorFor(kind, error);
    if (toolErrorProvesNoEffect(failure.code)) {
      write.cancelAdd();
      return failed(failure);
    }
  }
  let unconfirmed = failure !== undefined;
  const skipped = (error: MediaError, gone = false) =>
    skippedSearch(error, unconfirmed ? unknownMonitoring : searchLater(error, gone));
  // After a server failure give the search one more chance to verify its
  // original destination. Never retry a malformed or contradictory record.
  let checked: Awaited<ReturnType<typeof readChild>>;
  try {
    checked = await readChild(adapter, request, candidate);
  } catch (error) {
    if (!isUpstreamError(error) || error.status === undefined || error.status < 500) {
      return skipped(mediaErrorFor(kind, error));
    }
    const retry = await attempt(kind, () => readChild(adapter, request, candidate));
    if (!retry.ok) return skipped(retry.error);
    checked = retry.value;
  }
  if (!checked) return skipped(mediaError(kind, "conflict"));
  const current = checked.record;
  const same = current.id === record.id && current.externalId === record.externalId;
  // The same album's own state settles it, whether or not the request was
  // answered, and whichever artist the album is filed under by now.
  if (same) unconfirmed = !checked.held;
  const filed = current.parent;
  if (filed?.externalId === undefined) {
    return skipped(mediaError(kind, "unexpected_response"));
  }
  if (!same || filed.id !== record.parent?.id || filed.externalId !== record.parent.externalId) {
    return skipped(mediaError(kind, "conflict"));
  }
  const artistId = filed.id;
  const title = await settledTitle(adapter, kind, route.add.parent, artistId, filed.externalId);
  if ("error" in title) return skipped(title.error, title.missing);
  const folder = title.resource.path;
  if (typeof folder !== "string" || !folder.trim()) {
    return skipped(mediaError(kind, "unexpected_response"));
  }
  if (folder !== destination.path) return skipped(mediaError(kind, "conflict"));
  if (!checked.held) {
    return failed({
      ...(failure ?? mediaError(kind, "unexpected_response")),
      ...unknownMonitoring,
    });
  }
  // The search reply cannot confirm where the album is now. Even after
  // confirmed monitoring, its reservation lasts for the whole overlap.
  if (failure === undefined) write.confirmAdd(artistId);
  try {
    await startSearchCommand(adapter.client, route.application, search, name);
  } catch (error) {
    const refusal = mediaErrorFor(kind, error);
    const refused = toolErrorProvesNoEffect(refusal.code);
    // The album and its artist are read apart, and both have to be monitored by then.
    const found =
      title.resource.monitored === true && (await reachedAgain(context, adapter, kind, current));
    const advice = refused ? refusedSearch(refusal, found) : unconfirmedSearch;
    // The error says who starts or checks the search, so the warning does not.
    const shown = [
      ...(title.resource.monitored === false ? [unsearchedParentWarning] : []),
      refused ? searchNotStartedWarning : unconfirmedSearchWarning,
    ];
    return {
      ...succeeded(request, candidate, "added", undefined, shown),
      errors: [{ ...mediaError(kind, "partial_failure"), ...advice }],
    };
  }
  return succeeded(request, candidate, "added", undefined, title.warnings);
}
