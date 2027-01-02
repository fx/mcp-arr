import { isDeepStrictEqual } from "node:util";
import {
  type AddMediaRequest,
  addMediaPayload,
  type ConfigurationRecord,
  confirmedAddRecordId,
  confirmedAddTitleId,
  createChildRecord,
  createMedia,
  currentTagIds,
  hasPendingAddOptions,
  type LookupCandidate,
  lookupApplications,
  lookupProfiles,
  monitorSelections,
  type RecordChanges,
  readConfigurationRecords,
  readLookupCandidate,
  readRecordResource,
  recordApplications,
  recordResourcePath,
  recordState,
  relocatePath,
  rewriteResource,
  supportsMonitorSelection,
  titleIdOf,
  type UpstreamResource,
  withoutAddOptions,
  writeResource,
} from "../adapters/library/changes.js";
import {
  type CommandAcceptance,
  type CommandWorkflow,
  type DeletionChoices,
  deleteFileResource,
  deleteRecordResource,
  type FileChanges,
  type FileDependency,
  type FileResource,
  fileApplications,
  fileParentId,
  fileParentKinds,
  fileResourcePath,
  fileState,
  matchOption,
  moveCommandPayload,
  type NamedOption,
  type RenameProposal,
  readDeletionFile,
  readFileResource,
  readLanguageOptions,
  readParentFiles,
  readQualityOptions,
  readRenameProposals,
  recordDeletionQuery,
  recordDeletionState,
  recordPathState,
  recordTitle,
  renameCommandPayload,
  rewriteFileResource,
  startCommand,
} from "../adapters/library/files.js";
import type {
  ConfigurationPointerKind,
  MediaApplication,
  MediaFileKind,
  MediaLookupKind,
  MediaRecordKind,
  MetadataId,
} from "../adapters/library/model.js";
import {
  canonicalMetadataId,
  isMediaApplication,
  isMediaFileKind,
  isMediaLookupKind,
  mediaRecordKinds,
} from "../adapters/library/model.js";
import {
  type ChildAddParent,
  levelOf,
  lookupOf,
  type MediaApplicationProfile,
  type MediaChildAddProfile,
  mediaApplicationProfiles,
  modelsSeasons,
} from "../adapters/media-application.js";
import type { ApplicationId } from "../applications.js";
import type { UpstreamBody, UpstreamClient } from "../http/client.js";
import { isUpstreamError, UpstreamError } from "../http/errors.js";
import { type ConfiguredKeyCheck, withheldMarker } from "../http/secrets.js";
import { folderTarget, type PendingOutcome } from "../state/download-claims.js";
import type { PreconditionRead, ReadSetObservation } from "../state/plans.js";
import { type FileDeletion, titleLockKey } from "../state/title-locks.js";
import {
  createToolError,
  type ToolError,
  toolErrorForReferenceFailure,
  toolErrorForThrown,
  toolErrorProvesNoEffect,
} from "./errors.js";
import {
  libraryFileBarrier,
  removalPending,
  reserveAlbumMembership,
  reserveImportTarget,
  reserveLibraryRemoval,
  reserveMusicAdd,
  sourceBarriers,
  sourceConflict,
} from "./media/downloads.js";
import { type MediaError, mediaError } from "./media/errors.js";
import { kindProfiles } from "./media/kinds.js";
import { lookupAdvice } from "./media-reference-advice.js";
import type {
  ClaimReader,
  OperationHandler,
  OperationInvocation,
  OperationOutcome,
  PreconditionReader,
} from "./operations.js";
import type { Effect, EffectSeverity, ItemOutcome } from "./results.js";
import { maxBulkItems } from "./schemas/common.js";
import { type LibraryChangeIntent, libraryChangeIntentSchema } from "./schemas/library.js";
import { withUnknownOutcomeAdvice } from "./unknown-outcome.js";

/**
 * The `arr_library_change` add, monitoring, and edit handlers.
 *
 * The division of labour with the shared dispatcher is the point of this file.
 * Everything that decides whether a mutation may run happens in the
 * precondition reader: references are turned back into upstream identities,
 * dependencies are checked against the instance, and the current state of every
 * selected record is read. The dispatcher fingerprints that read for a plan and
 * compares it again before a planned apply. A reservation against concurrent
 * writes is taken immediately before dispatch, after this validation.
 *
 * The reader hands the handler exactly the state it validated, so an apply
 * writes over the resource it just checked rather than over one it re-read
 * afterwards.
 */

const contextKind = "library-change";

type ResolvedMediaKind = MediaRecordKind | MediaLookupKind;

interface MediaIdentity {
  readonly kind: ResolvedMediaKind;
  readonly id: number;
  /** Set when the reference names a season, which has no upstream id of its own. */
  readonly seasonNumber?: number | undefined;
}

/** One selected record, once its reference and current state have been read. */
interface ValidatedItem {
  readonly reference: string;
  readonly kind: MediaRecordKind;
  readonly id: number;
  readonly seasonNumber?: number | undefined;
  /**
   * The route of the resource this item is stored in, which is not always the
   * item itself: two seasons of a series share one, and so do a series and any
   * of its seasons. It is what groups items into writes, and it is the route
   * rather than the kind precisely because those two do not correspond.
   */
  readonly resourcePath: string;
  /** The resource as it was first read, before any of this call's rewrites. */
  readonly resource: UpstreamResource;
  /** Whether this item asks for a change to the resource as it was first read. */
  readonly changed: boolean;
}

type ItemValidation =
  | ({ readonly status: "ok" } & ValidatedItem)
  | { readonly status: "error"; readonly reference: string; readonly error: ToolError };

/**
 * One upstream resource this call will send back, with every selected item's
 * change already written over it.
 *
 * Grouping is what keeps a bulk change correct where several items live in one
 * resource: writing each item's own rewrite in turn would send the second
 * resource over the first and silently undo it. Each resource is sent once,
 * carrying every change asked of it.
 */
interface ResourceWrite {
  /** A bulk monitoring request can leave out records busy with other writes. */
  readonly monitoring?: {
    readonly ids: readonly number[];
    readonly pendingRemovals: ReadonlyMap<number, MediaError>;
    select(ids: readonly number[]): ResourceWrite;
  };
  /** The upstream route this resource is read from and written back to. */
  readonly path: string;
  readonly payload: UpstreamBody;
  readonly changed: boolean;
  /**
   * Set for a write that names several records in one request rather than
   * sending one record back: re-reads them once it has been answered and says
   * which of them now hold the requested state, so each item reports what the
   * application actually did rather than what the one answer implied.
   */
  readonly confirm?: ((client: UpstreamClient) => Promise<ReadonlySet<number>>) | undefined;
}

interface AddContext {
  readonly kind: typeof contextKind;
  readonly form: "add";
  readonly intent: "add_media";
  readonly candidate: LookupCandidate;
  readonly request: AddMediaRequest;
  /**
   * Set when the candidate is a record below a title — a Lidarr album — added
   * on its own, with how it is added and the title it is filed under.
   */
  readonly child?: ChildAdd | undefined;
}

interface ItemsContext {
  readonly kind: typeof contextKind;
  readonly form: "items";
  readonly intent: "set_monitoring" | "edit_media";
  readonly items: readonly ItemValidation[];
  readonly writes: readonly ResourceWrite[];
  /** Call-level notes the plan and an apply that sent something both repeat, such as a root move. */
  readonly warnings: readonly string[];
  /** What the change requests of the given items. */
  readonly effectsOf: (items: readonly ItemValidation[]) => readonly Effect[];
}

/**
 * One upstream request a file or deletion mutation will send.
 *
 * The request is carried as the call that sends it rather than as a route and a
 * payload, because these intents send three different kinds of request — a
 * whole-resource write, a record deletion with its explicit choices, a file
 * deletion — and the apply loop that dispatches them has no business knowing
 * which. The path is still here, because it is the grouping key: two references
 * that name the same resource share one request and report its one outcome.
 */
interface PendingRequest {
  /** Reservation contention is transient and never part of a plan's read set. */
  readonly importConflict?: ToolError | undefined;
  readonly recordDeletion?: string | undefined;
  readonly deletion?: FileDeletion | undefined;
  readonly reuseWarning?: string | undefined;
  readonly path: string;
  readonly send: (client: UpstreamClient) => Promise<unknown>;
}

/** One selected file or record, once its reference and current state are read. */
interface SelectedItem {
  readonly reference: string;
  /** The request this item rests on, absent when the item itself failed. */
  readonly requestPath?: string | undefined;
  readonly error?: ToolError | undefined;
  readonly warnings?: readonly string[] | undefined;
  /**
   * What the item reports once its request has succeeded, and only then: an
   * outcome a plan must not read as already true.
   */
  readonly appliedWarnings?: readonly string[] | undefined;
  /** What this item contributes to the read set, failures included. */
  readonly observation: Readonly<Record<string, unknown>>;
}

/**
 * A bulk mutation that sends one request per selected thing rather than
 * rewriting a shared resource: the deletions and the file-metadata edits.
 */
interface RequestsContext {
  readonly kind: typeof contextKind;
  readonly form: "requests";
  readonly intent: "delete_media" | "delete_file" | "update_file_metadata";
  readonly items: readonly SelectedItem[];
  readonly requests: readonly PendingRequest[];
  /** Call-level notes the plan and the apply both repeat. */
  readonly warnings: readonly string[];
  /**
   * What the plan says its requests will do, where the apply does not repeat
   * it: a file deletion, which each item whose request succeeded reports for
   * itself, so a refused request claims nothing.
   */
  readonly planWarnings: readonly string[];
  /** What the change requests of the given items. */
  readonly effectsOf: (items: readonly SelectedItem[]) => readonly Effect[];
}

/**
 * A mutation that runs as one allowlisted upstream command: a rename or a move.
 *
 * The payload is built by the precondition reader from what it read, so the
 * handler sends exactly what was validated and disclosed. A payload of
 * `undefined` means the reader found nothing to do, which an apply reports as
 * such rather than sending an empty command.
 */
interface CommandContext {
  readonly kind: typeof contextKind;
  readonly form: "command";
  readonly intent: "rename" | "move_media";
  readonly reference: string;
  readonly workflow: CommandWorkflow;
  readonly payload?: UpstreamBody | undefined;
  readonly warnings: readonly string[];
  readonly effects: readonly Effect[];
}

/**
 * What the precondition reader validated, handed to the handler unchanged.
 *
 * Each member carries a `form` as well as the intent it came from, and the
 * handler selects on the form rather than on the intent. That is deliberate:
 * the form says how a mutation is *sent* — one rewritten resource, one request
 * per selected thing, one allowlisted command — and several intents share each
 * of those. A handler keyed on the intent would repeat the same dispatch code
 * per variant and would let a variant added later fall through to the wrong one.
 */
type LibraryChangeContext = AddContext | ItemsContext | RequestsContext | CommandContext;

function isLibraryChangeContext(value: unknown): value is LibraryChangeContext {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === contextKind
  );
}

function invalid(
  invocation: OperationInvocation,
  message: string,
  remediation?: string,
): ToolError {
  return createToolError({
    code: "invalid_input",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
    remediation,
  });
}

function conflict(
  invocation: OperationInvocation,
  message: string,
  remediation?: string,
): ToolError {
  return createToolError({
    code: "conflict",
    remediation,
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
  });
}

function removalConflict(invocation: OperationInvocation, error: MediaError): ToolError {
  return {
    ...conflict(invocation, error.message, error.remediation),
    recoverable: error.recoverable,
  };
}

/** Hold the shared marker through validation and dispatch only. A preview
 * cannot establish where a delayed deletion will act on a moved track. */
function reserveFileWrite(
  invocation: OperationInvocation,
  application: MediaApplication,
): ToolError | undefined {
  if (invocation.mode !== "apply" || mediaApplicationProfiles[application].importUnit !== "album")
    return;
  const { downloadClaims: claims } = invocation.state;
  const marker = libraryFileBarrier(application);
  const release = invocation.onRelease && claims.tryShareTarget(marker);
  if (release) {
    invocation.onRelease?.(release);
    return;
  }
  const error = sourceConflict(claims, [marker]);
  return error
    ? removalConflict(invocation, error)
    : conflict(
        invocation,
        "an album file deletion is in progress",
        "Wait for the deletion to finish before retrying.",
      );
}

function albumFileConflict(invocation: OperationInvocation): ToolError {
  return conflict(
    invocation,
    "a concurrent removal may still be deleting album files at this destination.",
    "Wait for file deletion to finish before retrying the add.",
  );
}

function folderConflict(invocation: OperationInvocation): ToolError {
  return conflict(
    invocation,
    "a concurrent removal may still be deleting this folder.",
    "Wait for folder deletion to finish before retrying the add.",
  );
}

function refusedTitle(invocation: OperationInvocation): ToolError {
  return conflict(
    invocation,
    "the application reported a conflict, and this request added nothing",
    "Check whether the title is already in the library, and retry only if it is not.",
  );
}

function refusedAlbum(invocation: OperationInvocation): ToolError {
  return conflict(
    invocation,
    "the application reported a conflict; this request did not add the album, but it may have added its artist or removed an import-list exclusion",
    "Check the library for the album and its artist before retrying. If only the artist is there, refresh it in Lidarr first. If the album is missing, look it up again and add it from the new result; repeating this exact call sends nothing.",
  );
}

function unsupported(
  invocation: OperationInvocation,
  message: string,
  remediation?: string,
): ToolError {
  return createToolError({
    code: "unsupported_capability",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
    remediation,
  });
}

function blocked(error: ToolError): PreconditionRead {
  return { status: "blocked", error };
}

type Resolved<TValue> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: ToolError };

/**
 * Reads the media application a mutation targets.
 *
 * Prowlarr has no library, and the operation registry already declares these
 * variants for the media applications only, so this narrows a type rather than
 * enforcing a policy — but it refuses rather than assuming, because assuming
 * would mean sending a library write to whatever instance answered.
 */
function mediaApplicationOf(invocation: OperationInvocation): Resolved<MediaApplication> {
  return isMediaApplication(invocation.application)
    ? { ok: true, value: invocation.application }
    : { ok: false, error: unsupported(invocation, "this application has no media library") };
}

/**
 * Turns one media reference back into the identity it stands for.
 *
 * The dispatcher has already rejected a forged, expired, previous-lifetime, or
 * wrong-kind reference. What is checked here is what only this tool knows: that
 * the reference belongs to the instance being written to, and that it names a
 * kind this mutation can act on. A season's identity is composite upstream, so
 * it is split back into the series it belongs to and the season number.
 */
/** The kind a media reference names and the upstream identifier it carries. */
interface MediaEntry {
  readonly kind: string;
  readonly upstreamId: string;
}

function resolveMediaEntry(
  invocation: OperationInvocation,
  token: string,
  property: string,
): Resolved<MediaEntry> {
  const resolution = invocation.state.references.resolve(token, "media");
  if (!resolution.ok) {
    return {
      ok: false,
      error: toolErrorForReferenceFailure(resolution.reason, "media", invocation.application),
    };
  }

  const entry = resolution.entry;
  if (!entry.applications.includes(invocation.application)) {
    return { ok: false, error: invalid(invocation, `${property} names a different application`) };
  }
  if (entry.payload.kind !== "domain") {
    return { ok: false, error: invalid(invocation, `${property} does not name a library record`) };
  }

  const kind = entry.payload.snapshot.detail?.kind;
  if (typeof kind !== "string") {
    return { ok: false, error: invalid(invocation, `${property} does not name a library record`) };
  }
  return { ok: true, value: { kind, upstreamId: entry.payload.snapshot.upstreamId } };
}

function resolveMediaIdentity(
  invocation: OperationInvocation,
  token: string,
  property: string,
  intent: RecordIntent,
): Resolved<MediaIdentity> {
  const entry = resolveMediaEntry(invocation, token, property);
  if (!entry.ok) {
    return entry;
  }
  const { kind, upstreamId } = entry.value;
  if (!isResolvableKind(kind)) {
    return {
      ok: false,
      error: invalid(
        invocation,
        `${property} does not name a library record`,
        refusedKindAdvice(invocation.application, intent, kind),
      ),
    };
  }

  if (kind === "season") {
    const parts = /^(\d+)\/(\d+)$/u.exec(upstreamId);
    const seriesId = parts?.[1];
    const seasonNumber = parts?.[2];
    if (seriesId === undefined || seasonNumber === undefined) {
      return { ok: false, error: invalid(invocation, `${property} does not name a single season`) };
    }
    return {
      ok: true,
      value: { kind, id: Number(seriesId), seasonNumber: Number(seasonNumber) },
    };
  }

  // Matched before it is converted, because `Number` answers several strings
  // that are not a plain identifier by quietly changing them.
  if (!/^\d+$/u.test(upstreamId)) {
    return { ok: false, error: invalid(invocation, `${property} does not name a single record`) };
  }
  const id = Number(upstreamId);
  if (!Number.isSafeInteger(id)) {
    return { ok: false, error: invalid(invocation, `${property} does not name a single record`) };
  }
  return { ok: true, value: { kind, id } };
}

/** A lookup result a reference names, by its metadata source's identifier. */
interface LookupIdentity {
  readonly kind: MediaLookupKind;
  readonly metadataId: MetadataId;
}

/**
 * Turns an add's lookup reference back into the metadata identifier it names:
 * an integer TVDB or TMDB id, or a MusicBrainz id kept as text, as the metadata
 * source writes it. The text is only ever sent back to the lookup as a search
 * term, never interpolated into a route.
 */
function resolveLookupIdentity(
  invocation: OperationInvocation,
  token: string,
): Resolved<LookupIdentity> {
  const entry = resolveMediaEntry(invocation, token, "lookup");
  if (!entry.ok) {
    return entry;
  }
  const { kind, upstreamId } = entry.value;
  if (!isMediaLookupKind(kind)) {
    return { ok: false, error: invalid(invocation, "lookup must name a metadata lookup result") };
  }
  const field = lookupProfiles[kind].metadataIdField;
  if (field === "foreignArtistId" || field === "foreignAlbumId") {
    return upstreamId.trim() === ""
      ? { ok: false, error: invalid(invocation, "lookup does not name a single record") }
      : { ok: true, value: { kind, metadataId: upstreamId } };
  }
  const id = /^\d+$/u.test(upstreamId) ? Number(upstreamId) : Number.NaN;
  return Number.isSafeInteger(id)
    ? { ok: true, value: { kind, metadataId: id } }
    : { ok: false, error: invalid(invocation, "lookup does not name a single record") };
}

/** The intents that act on records the library already holds. */
type RecordIntent = Extract<
  LibraryChangeIntent["intent"],
  "set_monitoring" | "edit_media" | "delete_media" | "rename" | "move_media"
>;

/** The record kinds each of those intents can act on, whichever application has them. */
const acceptedKinds: Readonly<Record<RecordIntent, readonly MediaRecordKind[]>> = {
  set_monitoring: ["series", "season", "episode", "movie", "collection", "artist", "album"],
  edit_media: ["series", "movie", "collection", "artist"],
  /**
   * The records a deletion may remove.
   *
   * A season and an episode are parts of a series rather than resources of their
   * own, and a collection is a grouping Radarr keeps for movies it does not own
   * outright, so none of them is something a delete could remove without deciding
   * on the caller's behalf what else went with it. A Lidarr album is a resource
   * of its own with its own deletion, and what it leaves behind — the album
   * returning at its artist's next refresh unless excluded — is disclosed.
   */
  delete_media: ["series", "movie", "artist", "album"],
  /** The records whose files an instance will propose a rename for. */
  rename: ["series", "season", "movie", "artist", "album"],
  /** The records that own a folder of their own, and so can be moved. */
  move_media: ["series", "movie"],
};

/**
 * The advice for a reference whose kind this intent does not act on: the
 * library record of a lookup result where the intent accepts that, and
 * otherwise the kinds it accepts. No other record is offered: one of an
 * accepted kind would be another target, such as the whole series a refused
 * season belongs to.
 */
function refusedKindAdvice(application: ApplicationId, intent: RecordIntent, kind: string): string {
  const served = servedKinds(application, intent);
  return (
    lookupAdvice(served, kind, intent === "set_monitoring" || intent === "edit_media") ??
    `This intent cannot act on that record. For this application it accepts only these kinds: ${served.join(", ")}.`
  );
}

/** The record kinds an intent accepts that this application has. */
function servedKinds(application: ApplicationId, intent: RecordIntent): readonly MediaRecordKind[] {
  return acceptedKinds[intent].filter((kind) => recordApplications[kind] === application);
}

const resolvableKinds: readonly string[] = [
  "series",
  "season",
  "episode",
  "movie",
  "collection",
  "artist",
  "album",
  "series_lookup",
  "movie_lookup",
];

function isResolvableKind(kind: string): kind is ResolvedMediaKind {
  return resolvableKinds.includes(kind);
}

function isRecordKind(kind: ResolvedMediaKind): kind is MediaRecordKind {
  return (mediaRecordKinds as readonly string[]).includes(kind);
}

/**
 * Turns one configuration reference back into the upstream identifier it names.
 *
 * The kind is checked here rather than at the schema, because every
 * configuration reference has the same published shape: a root folder supplied
 * where a quality profile belongs is a wrong-kind reference this tool has to
 * catch, and catching it costs no upstream request.
 */
function resolveConfigurationId(
  invocation: OperationInvocation,
  token: string,
  expected: ConfigurationPointerKind,
  property: string,
): Resolved<string> {
  const resolution = invocation.state.references.resolve(token, "configuration");
  if (!resolution.ok) {
    return {
      ok: false,
      error: toolErrorForReferenceFailure(
        resolution.reason,
        "configuration",
        invocation.application,
      ),
    };
  }

  const entry = resolution.entry;
  if (!entry.applications.includes(invocation.application)) {
    return { ok: false, error: invalid(invocation, `${property} names a different application`) };
  }
  if (entry.payload.kind !== "domain" || entry.payload.snapshot.detail?.kind !== expected) {
    return {
      ok: false,
      error: invalid(invocation, `${property} must name a ${expected.replaceAll("_", " ")}`),
    };
  }
  return { ok: true, value: entry.payload.snapshot.upstreamId };
}

/**
 * Finds the configuration object a reference names in the instance's own list.
 *
 * A reference is matched on the identifier it was minted from and, for a root
 * folder, on its path as well, because a root folder is named by its path in a
 * library record and by an id in the root-folder list. Not finding it is a
 * stale reference rather than a conflict: the remedy is to read the
 * configuration again.
 */
function matchConfiguration(
  records: readonly ConfigurationRecord[],
  upstreamId: string,
): ConfigurationRecord | undefined {
  // The identifier is tried across the whole list before any name is, so a
  // record whose name happens to read like another record's identifier cannot
  // shadow the record that identifier actually names.
  return (
    records.find((record) => String(record.id) === upstreamId) ??
    records.find((record) => record.name !== undefined && record.name === upstreamId)
  );
}

interface DependencyRequest {
  readonly token: string;
  readonly kind: ConfigurationPointerKind;
  readonly property: string;
}

interface DependencyResult {
  readonly request: DependencyRequest;
  readonly record: ConfigurationRecord;
}

/**
 * Validates every configuration dependency one mutation names.
 *
 * Each kind's list is read at most once per call, so naming ten tags costs one
 * request, and the resolved records become part of the read set — a plan that
 * was validated against a profile which has since been deleted must not apply.
 */
async function readDependencies(
  invocation: OperationInvocation,
  application: MediaApplication,
  requests: readonly DependencyRequest[],
): Promise<Resolved<readonly DependencyResult[]>> {
  const lists = new Map<ConfigurationPointerKind, readonly ConfigurationRecord[]>();
  const results: DependencyResult[] = [];

  for (const request of requests) {
    const resolved = resolveConfigurationId(
      invocation,
      request.token,
      request.kind,
      request.property,
    );
    if (!resolved.ok) {
      return resolved;
    }

    let records = lists.get(request.kind);
    if (records === undefined) {
      records = await readConfigurationRecords(
        invocation.adapter.client,
        application,
        request.kind,
      );
      lists.set(request.kind, records);
    }

    const record = matchConfiguration(records, resolved.value);
    if (record === undefined) {
      return {
        ok: false,
        error: createToolError({
          code: "stale_reference",
          message: `${application}: the ${request.property} this call names no longer exists on this instance`,
          application,
        }),
      };
    }
    // A root folder named by its path that reports none has nothing that
    // could be sent as a destination on disk.
    if (
      request.kind === "root_folder" &&
      mediaApplicationProfiles[application].rootFoldersByPath &&
      record.name === undefined
    ) {
      return {
        ok: false,
        error: createToolError({
          code: "unexpected_response",
          message: `${application}: the ${request.property} this call names reports no path on this instance`,
          application,
        }),
      };
    }
    results.push({ request, record });
  }

  return { ok: true, value: results };
}

/**
 * The read-set entries of a mutation's configuration dependencies.
 *
 * A metadata profile is sent and disclosed by its id alone, so its display
 * name is nothing a plan rests on, and renaming it leaves the plan valid. With
 * `namedByPathOnly`, the same holds for every dependency but a root folder,
 * whose path is what the write sends.
 */
function dependencyObservations(
  results: readonly DependencyResult[],
  namedByPathOnly = false,
): readonly ReadSetObservation[] {
  return results.map((result) => {
    const kind = result.request.kind;
    const byId = kind === "metadata_profile" || (namedByPathOnly && kind !== "root_folder");
    return {
      key: `${result.request.property}:${result.request.token}`,
      value: byId
        ? { kind, id: result.record.id }
        : { kind, id: result.record.id, name: result.record.name },
    };
  });
}

function parseIntent(invocation: OperationInvocation): Resolved<LibraryChangeIntent> {
  const parsed = libraryChangeIntentSchema.safeParse(invocation.input);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : {
        ok: false,
        error: invalid(
          invocation,
          "the arguments do not match the arr_library_change input schema",
        ),
      };
}

/**
 * One disclosed effect.
 *
 * The severity is a parameter rather than a constant because this tool now
 * spans both kinds of consequence: changing what an application believes, and
 * changing what is on the disk underneath it. A plan never softens the second
 * into the first — the deletions, the renames, and the moves declare themselves
 * destructive even though it makes the plan read worse.
 */
function effect(
  application: MediaApplication,
  summary: string,
  severity: EffectSeverity = "consequential",
): Effect {
  return { application, severity, summary };
}

/* -------------------------------------------------------------------------- */
/* add_media                                                                   */
/* -------------------------------------------------------------------------- */

/** A record added on its own below its title, and the title as the read found it. */
interface ChildAdd {
  readonly profile: MediaChildAddProfile;
  readonly parent: ChildAddParent;
  readonly parentKey: string;
  /** The title's name, as the plan discloses it. */
  readonly parentTitle: string;
}

/** A field of a record that holds non-blank text, or `undefined`. */
function textOf(resource: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const value = resource[field];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A record nested in an upstream resource, where it is one. */
function nestedRecord(
  resource: Readonly<Record<string, unknown>>,
  field: string,
): Readonly<Record<string, unknown>> | undefined {
  const value = resource[field];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The metadata identifier of the title a child candidate nests: the artist of
 * an album lookup result, or `undefined` when it names none.
 */
function nestedTitleId(
  childProfile: MediaChildAddProfile,
  candidate: LookupCandidate,
): { readonly resource: Readonly<Record<string, unknown>>; readonly id: string } | undefined {
  const resource = nestedRecord(candidate.resource, childProfile.parentResource);
  const id =
    resource === undefined ? undefined : textOf(resource, childProfile.parentMetadataIdField);
  return resource === undefined || id === undefined ? undefined : { resource, id };
}

type ChildParentRead =
  | {
      readonly ok: true;
      readonly child: ChildAdd;
      readonly observation: ReadSetObservation;
    }
  | { readonly ok: false; readonly error: ToolError };

/**
 * Decides which title a record added on its own is filed under.
 *
 * The candidate nests its title, and the library is asked, bounded by the
 * title's metadata identifier, whether it already holds it. A title that is
 * new is sent as the candidate nests it; one already in the library must have
 * finished applying its own add, or the actions still pending on it would undo
 * this add's monitoring after it reported success, and must be recorded under
 * the identifier the candidate names, because the add is claimed under that
 * one. Either way what was found is fingerprinted, because the plan discloses
 * it: a different title, or one that arrived or became unsettled since, makes
 * the plan stale rather than adding under it.
 */
async function readChildParent(
  invocation: OperationInvocation,
  application: MediaApplication,
  childProfile: MediaChildAddProfile,
  candidate: LookupCandidate,
): Promise<ChildParentRead> {
  const profile = mediaApplicationProfiles[application];
  const nested = nestedTitleId(childProfile, candidate);
  const titleField = lookupOf(profile, profile.record.kind)?.titleField;
  if (nested === undefined || profile.findTitle === undefined || titleField === undefined) {
    return {
      ok: false,
      error: conflict(
        invocation,
        `that lookup result names no ${profile.record.kind} it belongs to, so it cannot be added`,
      ),
    };
  }

  // Found by its metadata identifier, then read by its own id: the record the
  // settled-artist guard reads, and the one sent.
  const found = await profile.findTitle(invocation.adapter.client, application, nested.id);
  const held =
    found === undefined
      ? undefined
      : await readRecordResource(
          invocation.adapter.client,
          application,
          profile.record.kind,
          found.id,
        );
  // A held title is disclosed by its own record's name, which is what the
  // plan rests on; a new one by the name the lookup gives it.
  const parentTitle = textOf(held ?? nested.resource, titleField);
  if (parentTitle === undefined) {
    return {
      ok: false,
      error: conflict(
        invocation,
        `that lookup result names no ${profile.record.kind} it belongs to, so it cannot be added`,
      ),
    };
  }
  let parent: ChildAddParent;
  if (held === undefined) {
    parent = { status: "new", resource: nested.resource };
  } else {
    if (hasPendingAddOptions(held)) {
      return { ok: false, error: pendingAddConflict(invocation, profile) };
    }
    // The record is sent as read, and Lidarr files the album under whatever
    // artist it names. So it has to name the artist this add is claimed on: an
    // artist found under an id it was merged from names another one.
    const stored = textOf(held, childProfile.parentMetadataIdField);
    if (
      held.id !== found?.id ||
      stored === undefined ||
      canonicalMetadataId(stored) !== canonicalMetadataId(nested.id)
    ) {
      return {
        ok: false,
        error: conflict(
          invocation,
          `the ${profile.record.kind} that lookup result belongs to is recorded under a different metadata identifier than the lookup names, so the add was not sent`,
        ),
      };
    }
    parent = { status: "existing", resource: held };
  }

  const parentKey = titleLockKey(profile.record.kind, nested.id);
  return {
    ok: true,
    child: { profile: childProfile, parent, parentTitle, parentKey },
    observation: {
      // Keyed by the id's canonical form, so the same artist spelled
      // differently on a later read leaves an unchanged plan valid.
      key: `${profile.record.kind}:${canonicalMetadataId(nested.id)}`,
      value: {
        title: parentTitle,
        existing: held?.id ?? null,
        // Only a settled title gets this far, and a plan made against one is
        // what a title whose add is pending again must invalidate.
        pendingAdd: false,
      },
    },
  };
}

/** The refusal of an add of a record below a title that the library already holds. */
function heldChildConflict(invocation: OperationInvocation, title: string): ToolError {
  return createToolError({
    code: "conflict",
    message: `${invocation.application}: “${title}” is already in this library, monitored or not; set its monitoring instead of adding it again`,
    application: invocation.application,
    remediation:
      "Read the record from arr_library_query and call arr_library_change with intent set_monitoring on its reference.",
  });
}

/**
 * The new-item monitoring an add sends where the caller named none: `none`, for
 * an artist add as for an album add. An add asks for what it names; monitoring
 * whatever the metadata source reports for the artist later would extend it to
 * a discography nobody asked for, and the plan says which value is sent.
 */
const defaultNewItemMonitoring = "none";

/**
 * Validates an add before anything is created.
 *
 * Three things have to hold, and all three are read from the instance rather
 * than assumed: the candidate still exists in its metadata source, it is not
 * already a library record, and the root folder, profiles, and tags the caller
 * named still exist. The candidate's library identity is part of the read set,
 * so a record added between planning and applying makes the plan stale instead
 * of producing a duplicate.
 *
 * A candidate below a title — a Lidarr album — also decides which title it is
 * filed under, and whether that title is new or already in the library. Where
 * the application keeps an added title's pending add actions on its record,
 * the read reports the title it decided on as the claim the apply must hold.
 */
async function readAddPreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "add_media" }>,
): Promise<PreconditionRead> {
  if (intent.application !== application) {
    return blocked(invalid(invocation, "the named application is not the one being called"));
  }
  // The title comes first: no other argument helps one that cannot be added.
  const identity = resolveLookupIdentity(invocation, intent.lookup);
  if (!identity.ok) {
    return blocked(identity.error);
  }
  const { kind, metadataId } = identity.value;
  if (lookupApplications[kind] !== application) {
    return blocked(
      unsupported(
        invocation,
        "that lookup result belongs to another application",
        "This application cannot add that title.",
      ),
    );
  }

  const profile = mediaApplicationProfiles[application];
  if (!supportsMonitorSelection(application, intent.monitor)) {
    return blocked(
      invalid(
        invocation,
        `this application supports the monitor selections: ${monitorSelections[application].join(", ")}`,
        `Set monitor to one of these: ${monitorSelections[application].join(", ")}.`,
      ),
    );
  }
  const foreign = foreignTitleOptions(profile, intent);
  if (foreign.length > 0) {
    return blocked(
      invalid(
        invocation,
        `this application does not model ${foreign.join(" or ")}`,
        `Leave out ${foreign.join(" and ")}.`,
      ),
    );
  }
  if (profile.metadataProfiles && intent.metadataProfile === undefined) {
    return blocked(invalid(invocation, "metadataProfile is required for this application"));
  }

  const childProfile =
    profile.childAdd?.kind === lookupProfiles[kind].record ? profile.childAdd : undefined;
  const readAddDependencies = () =>
    readDependencies(invocation, application, [
      { token: intent.rootFolder, kind: "root_folder", property: "rootFolder" },
      { token: intent.qualityProfile, kind: "quality_profile", property: "qualityProfile" },
      ...(intent.metadataProfile === undefined
        ? []
        : [
            {
              token: intent.metadataProfile,
              kind: "metadata_profile" as const,
              property: "metadataProfile",
            },
          ]),
      ...(intent.tags ?? []).map((token) => ({ token, kind: "tag" as const, property: "tags" })),
    ]);

  // A title add reads its configuration first, as it always has. A record
  // added under a title reads the candidate and its title first, because only
  // a new title takes the add's root folder, profiles, and tags: under one
  // already in the library they are not applied, so they are neither read nor
  // depended on.
  let dependencies: Resolved<readonly DependencyResult[]> | undefined;
  if (childProfile === undefined) {
    dependencies = await readAddDependencies();
    if (!dependencies.ok) {
      return blocked(dependencies.error);
    }
  }

  const client = invocation.adapter.client;
  const candidate = await readLookupCandidate(client, application, kind, metadataId);
  if (candidate === undefined) {
    return blocked(
      createToolError({
        code: "stale_reference",
        message: `${application}: that lookup result is no longer offered by this instance`,
        application,
      }),
    );
  }

  const write = profile.pendingAddOptions ? invocation.titleWrite : undefined;
  const parentId =
    childProfile === undefined ? candidate.metadataId : nestedTitleId(childProfile, candidate)?.id;
  if (
    parentId !== undefined &&
    write?.overlapsFileDeletion(titleLockKey(profile.record.kind, parentId))
  ) {
    return blocked(folderConflict(invocation));
  }

  let child: ChildAdd | undefined;
  const childObservations: ReadSetObservation[] = [];
  let claims: readonly string[] = [];
  if (childProfile === undefined) {
    // The lookup marks a title the library holds only for the spelling it
    // matched, so where the library can be asked, it is asked too.
    const held =
      candidate.existingId !== undefined ||
      (await profile.findTitle?.(client, application, candidate.metadataId)) !== undefined;
    if (held) {
      return blocked(
        conflict(
          invocation,
          `“${candidate.title}” is already in this library; edit the existing record instead of adding it again`,
          "Read the record from arr_library_query. Once the application has finished adding it, call arr_library_change with intent edit_media on its reference.",
        ),
      );
    }
    if (profile.pendingAddOptions) {
      claims = [titleLockKey(profile.record.kind, candidate.metadataId)];
    }
  } else {
    // The lookup marks a record the library holds only for the spelling it
    // matched, and only under the title it now names. So the library is asked
    // for the record itself, wherever it is filed, and one it holds, monitored
    // or not, is never added again.
    const key = titleLockKey(childProfile.kind, candidate.metadataId);
    if (typeof parentId === "string") write?.rememberParent(key, parentId);
    const pending = write && removalPending(invocation.state.downloadClaims, key);
    if (pending) return blocked(removalConflict(invocation, pending));
    const held =
      candidate.existingId !== undefined ||
      (await childProfile.findHeld(client, application, candidate.metadataId)) !== undefined;
    // The album may have left the library under a different artist during this read.
    if (write?.overlapsFileDeletion(key)) return blocked(albumFileConflict(invocation));
    if (held) {
      return blocked(heldChildConflict(invocation, candidate.title));
    }
    const parent = await readChildParent(invocation, application, childProfile, candidate);
    if (!parent.ok) {
      return blocked(parent.error);
    }
    child = parent.child;
    childObservations.push(parent.observation);
    claims = [child.parentKey];
    if (child.parent.status === "existing") {
      // The title's own records are compared by canonical id too, so one held
      // under another spelling is not added again.
      const wanted = canonicalMetadataId(candidate.metadataId);
      const records = await childProfile.readHeld(client, application, child.parent.resource.id);
      if (
        records.some((record) => {
          const id = textOf(record, childProfile.metadataIdField);
          return id !== undefined && canonicalMetadataId(id) === wanted;
        })
      ) {
        return blocked(heldChildConflict(invocation, candidate.title));
      }
    } else {
      dependencies = await readAddDependencies();
      if (!dependencies.ok) {
        return blocked(dependencies.error);
      }
    }
  }

  const resolved = dependencies?.ok === true ? dependencies.value : [];
  const rootFolder = resolved.find((entry) => entry.request.kind === "root_folder");
  const qualityProfile = resolved.find((entry) => entry.request.kind === "quality_profile");
  const metadataProfile = resolved.find((entry) => entry.request.kind === "metadata_profile");
  const rootFolderPath = rootFolder?.record.name;
  if (
    dependencies !== undefined &&
    (rootFolderPath === undefined || qualityProfile === undefined)
  ) {
    return blocked(
      conflict(invocation, "this instance reported no usable root folder or quality profile"),
    );
  }

  const context: AddContext = {
    kind: contextKind,
    form: "add",
    intent: "add_media",
    candidate,
    request: {
      rootFolderPath,
      qualityProfileId: qualityProfile?.record.id,
      metadataProfileId: metadataProfile?.record.id,
      tagIds: resolved
        .filter((entry) => entry.request.kind === "tag")
        .map((entry) => entry.record.id),
      monitor: intent.monitor,
      // Always sent where the application models it, so the candidate's own
      // value, which the plan neither discloses nor fingerprints, never decides.
      monitorNewItems:
        intent.monitorNewItems ??
        (profile.newItemMonitorSelections.length > 0 ? defaultNewItemMonitoring : undefined),
      searchOnAdd: intent.searchOnAdd,
    },
    child,
  };

  return {
    status: "ok",
    validated: context,
    observations: [
      {
        key: `lookup:${intent.lookup}`,
        // The title is fingerprinted alongside the identity because the plan
        // discloses it: a caller that planned to add one title must not have a
        // different one added by applying that plan. The rest of a candidate's
        // metadata is deliberately not, because both applications refresh it
        // from their own source when the record is created, so a refreshed
        // overview or rating changes nothing about the effect. A MusicBrainz id
        // is kept in its canonical form, so the source respelling it does not.
        value: {
          metadataId:
            typeof candidate.metadataId === "string"
              ? canonicalMetadataId(candidate.metadataId)
              : candidate.metadataId,
          title: candidate.title,
          existing: candidate.existingId ?? null,
        },
      },
      ...childObservations,
      // A Lidarr add sends and discloses its profiles and tags by id, and its
      // root folder by path. Sonarr's and Radarr's adds keep the read sets
      // their plans have always had.
      ...dependencyObservations(resolved, profile.rootFoldersByPath),
    ],
    claims,
  };
}

/**
 * What an add requests, and what the application does with it that the request
 * does not name.
 *
 * An album added on its own adds its artist too when the artist is new, and
 * Lidarr removes any import-list exclusion of either, so both are effects. An
 * album filed under an artist already in the library leaves that artist as it
 * is, so the add's own root folder, profiles, and new-album monitoring do
 * nothing, and the plan says so rather than letting them read as applied.
 */
function addEffects(
  application: MediaApplication,
  context: AddContext,
): { readonly effects: readonly Effect[]; readonly warnings: readonly string[] } {
  const profile = mediaApplicationProfiles[application];
  const title = context.candidate.title;
  const effects: Effect[] = [];
  const warnings: string[] = [];
  const child = context.child;

  if (child === undefined) {
    const newItems = context.request.monitorNewItems;
    const level = profile.childAdd?.kind;
    effects.push(
      effect(
        application,
        newItems === undefined || level === undefined
          ? `add “${title}” to the library`
          : `add “${title}” to the library, with ${level} monitoring ${context.request.monitor} and new-${level} monitoring ${newItems}`,
      ),
    );
    if (profile.noneMonitorsNothing && context.request.monitor === "none") {
      effects.push(
        effect(
          application,
          `create “${title}” unmonitored: with monitor none the application leaves the ${profile.record.kind} unmonitored`,
        ),
      );
    }
  } else {
    const level = child.profile.kind;
    effects.push(effect(application, `add the ${level} “${title}” to the library, monitored`));
    if (child.parent.status === "new") {
      effects.push(
        effect(
          application,
          `add its ${profile.record.kind} “${child.parentTitle}” to the library, monitored, with only “${title}” of its ${level}s monitored and new-${level} monitoring ${context.request.monitorNewItems ?? defaultNewItemMonitoring}`,
        ),
      );
    } else {
      warnings.push(
        `“${child.parentTitle}” is already in the library: “${title}” is added under it unchanged, and this add's root folder, profiles, tags, and new-${level} monitoring are not applied`,
      );
    }
    effects.push(
      effect(
        application,
        `remove any import-list exclusion of “${title}” or of “${child.parentTitle}”`,
      ),
    );
  }
  if (context.request.searchOnAdd) {
    effects.push(effect(application, `start an acquisition search for “${title}”`));
  }
  if (profile.addRefetchesMetadata) {
    warnings.push(
      `the application re-reads “${title}” from its metadata service when adding it, and the add fails if that service does`,
    );
  }
  return { effects, warnings };
}

/* -------------------------------------------------------------------------- */
/* set_monitoring and edit_media                                               */
/* -------------------------------------------------------------------------- */

/**
 * The named options only some applications model, which this one does not: a
 * metadata profile and new-item monitoring. Naming either is refused rather
 * than sent, because the write replaces a whole resource and would tell the
 * application something about itself that is not true of it.
 */
function foreignTitleOptions(
  profile: MediaApplicationProfile,
  options: {
    readonly metadataProfile?: string | undefined;
    readonly monitorNewItems?: string | undefined;
  },
): readonly string[] {
  return [
    ...(options.metadataProfile !== undefined && !profile.metadataProfiles
      ? ["metadataProfile"]
      : []),
    ...(options.monitorNewItems !== undefined &&
    !profile.newItemMonitorSelections.some((selection) => selection === options.monitorNewItems)
      ? ["monitorNewItems"]
      : []),
  ];
}

/**
 * The refusal of a write that could race the actions an added title still has
 * pending. Static: it names no record, because what the caller does next —
 * wait, then retry — does not depend on which one.
 */
function pendingAddConflict(
  invocation: OperationInvocation,
  profile: MediaApplicationProfile,
): ToolError {
  return createToolError({
    code: "conflict",
    message: `${invocation.application}: the application is still applying this ${profile.record.kind}'s initial add, and would undo this change when it finishes`,
    application: invocation.application,
    remediation: `Wait a short while for the application to finish adding the ${profile.record.kind}, then retry the same call.`,
  });
}

/**
 * The pending-add guard of one monitoring change or edit.
 *
 * Where the application keeps an added title's pending add actions on its
 * record, a title is refused while its own actions are still pending, and a
 * record under it while its title's are, because applying them after the
 * write reported success would undo or re-arm what it did. Any other
 * application passes everything and reads nothing.
 *
 * A title that is still pending refuses the whole call, in plan mode as in
 * apply, rather than one item of it, so a plan is never recorded while one is
 * unsettled. A title that cannot be read at all fails only the items resting
 * on it, as any other unreadable selection does. Each title is read once per
 * call, and every title found settled joins the read set, so a plan made
 * against it is refused at apply once its options are pending again.
 *
 * Every title found settled is also a claim the write must hold, by its
 * metadata identifier, so a title that names none fails the items resting on
 * it: nothing could serialize a write to it with another.
 *
 * A deletion or a rename does not race an add's pending actions, so it reads
 * its titles only for their claims: with `settles` false, a pending title is
 * not refused and nothing joins the read set.
 */
interface SettledGuard {
  /** The refusal of one record of a kind, or `undefined` once its title has settled. */
  check(record: UpstreamResource, kind: MediaRecordKind): Promise<ToolError | undefined>;
  /** The refusal of the whole call, once any title checked has refused it. */
  refusal(): ToolError | undefined;
  /** Every title found settled, for the read set. */
  observations(): readonly ReadSetObservation[];
  /** The claim key of every title found settled. */
  claims(): readonly string[];
  /** The title checked for this record, including its actual folder. */
  title(id: number): { key: string; folder: unknown } | undefined;
  /** The failure of a read of one title, where its read failed. */
  unread(titleId: number): ToolError | undefined;
}

function settledGuard(
  invocation: OperationInvocation,
  application: MediaApplication,
  settles = true,
): SettledGuard {
  const profile = mediaApplicationProfiles[application];
  const titles = new Map<number, Promise<Resolved<UpstreamResource>>>();
  const unread = new Map<number, ToolError>();
  const settled = new Map<number, { key: string; folder: unknown }>();
  let refused: ToolError | undefined;

  const accept = (title: UpstreamResource): ToolError | undefined => {
    if (settles && hasPendingAddOptions(title)) {
      refused ??= pendingAddConflict(invocation, profile);
      return refused;
    }
    const claim = titleClaim(profile, title);
    if (claim === undefined) {
      return createToolError({
        code: "unexpected_response",
        message: `${application}: a ${profile.record.kind} this write touches names no metadata identifier, so this item's write cannot be serialized with others to it and was not sent`,
        application,
      });
    }
    // Two reads of one title in this call that name it differently leave no
    // one claim every write resting on it is held under, so the whole call is
    // refused rather than one of them kept.
    const earlier = settled.get(title.id)?.key;
    if (earlier !== undefined && earlier !== claim) {
      refused ??= conflict(
        invocation,
        `this ${profile.record.kind}'s metadata identifier changed between two reads of it in this call, and nothing was sent`,
      );
      return refused;
    }
    settled.set(title.id, { key: claim, folder: title.path });
    return undefined;
  };
  const readTitle = (id: number): Promise<Resolved<UpstreamResource>> => {
    let read = titles.get(id);
    if (read === undefined) {
      read = readRecordResource(
        invocation.adapter.client,
        application,
        profile.record.kind,
        id,
      ).then(
        (value): Resolved<UpstreamResource> => ({ ok: true, value }),
        (error: unknown): Resolved<UpstreamResource> => {
          const failure = toolErrorForThrown(error, application);
          unread.set(id, failure);
          return { ok: false, error: failure };
        },
      );
      titles.set(id, read);
    }
    return read;
  };

  return {
    async check(record, kind) {
      if (!profile.pendingAddOptions) {
        return undefined;
      }
      if (kind === profile.record.kind) {
        return accept(record);
      }
      const titleId = titleIdOf(record, profile);
      if (titleId === undefined) {
        return conflict(
          invocation,
          settles
            ? `this record names no ${profile.record.kind}, so whether that ${profile.record.kind} has finished being added cannot be read`
            : `this record names no ${profile.record.kind}, so a write to it cannot be serialized with others to that ${profile.record.kind}`,
        );
      }
      const title = await readTitle(titleId);
      if (!title.ok) return title.error;
      if (title.value.id !== titleId) {
        const failure = createToolError({
          code: "unexpected_response",
          message: `${application}: the requested ${profile.record.kind} returned a different id`,
          application,
        });
        unread.set(titleId, failure);
        return failure;
      }
      return accept(title.value);
    },
    refusal: () => refused,
    observations: () =>
      [...(settles ? settled.keys() : [])].map((id) => ({
        key: `settled:${profile.record.kind}:${id}`,
        value: { pendingAdd: false },
      })),
    claims: () => [...new Set([...settled.values()].map(({ key }) => key))],
    title: (id) => settled.get(id),
    unread: (titleId) => unread.get(titleId),
  };
}

/**
 * The one claim key of a title, shared with the `media` toolset's removal: its
 * record kind and its metadata identifier, so `artist:<MusicBrainz id>`
 * whichever toolset, client, or spelling of the id takes it.
 */
function titleClaim(
  profile: MediaApplicationProfile,
  title: UpstreamResource,
  kind: MediaRecordKind = profile.record.kind,
): string | undefined {
  const field = lookupOf(profile, kind)?.metadataIdField;
  const id = field === undefined ? undefined : textOf(title, field);
  return id === undefined ? undefined : titleLockKey(kind, id);
}

/** The monitored flag a record reports, where it reports one. */
function monitoredFlag(resource: UpstreamResource): boolean | undefined {
  return typeof resource.monitored === "boolean" ? resource.monitored : undefined;
}

/**
 * Checks that one selected reference names a record this intent can act on.
 *
 * The intents differ in what they can reach: monitoring reaches every record
 * kind both applications model, while a profile, root folder, or tag exists
 * only on the records that own one — an episode has no quality profile, so
 * asking to change one is refused rather than silently ignored — and a deletion
 * or a move reaches only a record that is its own thing on disk.
 */
function checkItemKind(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: RecordIntent,
  kind: ResolvedMediaKind,
): Resolved<MediaRecordKind> {
  if (!isRecordKind(kind) || !acceptedKinds[intent].includes(kind)) {
    return {
      ok: false,
      error: unsupported(
        invocation,
        `this intent accepts ${servedKinds(application, intent).join(", ")} records, not a ${kind.replaceAll("_", " ")}`,
        refusedKindAdvice(application, intent, kind),
      ),
    };
  }
  if (recordApplications[kind] !== application) {
    return {
      ok: false,
      error: unsupported(
        invocation,
        `this application has no ${kind} records`,
        "This application cannot act on that record.",
      ),
    };
  }
  return { ok: true, value: kind };
}

/**
 * Which application owns each application-specific edit field.
 *
 * The published `changes` object carries the union of both applications' fields,
 * so the pairing has to be enforced here. Sending Sonarr's series type to Radarr
 * is not a harmless extra property: the write replaces the whole resource, and
 * an application that does not model the field would be told something about
 * itself that is not true of it.
 */
const editFieldApplications: Readonly<Record<string, MediaApplication>> = {
  seriesType: "sonarr",
  minimumAvailability: "radarr",
};

/** The named edits the target application has no field for. */
function foreignEditFields(
  application: MediaApplication,
  changes: Readonly<Record<string, unknown>>,
): readonly string[] {
  return Object.entries(editFieldApplications)
    .filter(([field, owner]) => changes[field] !== undefined && owner !== application)
    .map(([field]) => field);
}

/**
 * Refuses an edit naming fields the application does not model. Leaving them
 * out is advised only where the call then still asks for an edit.
 */
function checkEditFields(
  invocation: OperationInvocation,
  application: MediaApplication,
  changes: Extract<LibraryChangeIntent, { intent: "edit_media" }>["changes"],
): ToolError | undefined {
  const foreign = [
    ...foreignEditFields(application, changes),
    ...foreignTitleOptions(mediaApplicationProfiles[application], changes),
  ];
  if (foreign.length === 0) {
    return undefined;
  }
  const { tags, ...others } = changes;
  const editsMore =
    (tags?.add ?? []).length + (tags?.remove ?? []).length > 0 ||
    Object.entries(others).some(
      ([field, value]) => value !== undefined && !foreign.includes(field),
    );
  const message = `this application does not model ${foreign.join(" or ")}`;
  const paths = foreign.map((field) => `changes.${field}`).join(" and ");
  return editsMore
    ? invalid(invocation, message, `Leave out ${paths}.`)
    : unsupported(invocation, message, `This application cannot edit ${paths}.`);
}

interface ItemChanges {
  readonly changes: RecordChanges;
  /** Tag identifiers to add and remove, applied against each record's own list. */
  readonly addTags: readonly number[];
  readonly removeTags: readonly number[];
}

/** Whether a change adds or removes tags, which rests on the tags a record already has. */
function changesTags(changes: ItemChanges): boolean {
  return changes.addTags.length > 0 || changes.removeTags.length > 0;
}

function tagChangesFor(current: readonly number[], changes: ItemChanges): readonly number[] {
  const removed = new Set(changes.removeTags);
  const kept = current.filter((tag) => !removed.has(tag));
  return [...new Set([...kept, ...changes.addTags])];
}

interface ReadItemsResult {
  readonly items: readonly ItemValidation[];
  readonly writes: readonly ResourceWrite[];
  readonly guard: SettledGuard;
}

interface SelectedRecord {
  readonly identity: MediaIdentity;
  readonly kind: MediaRecordKind;
}

/** Resolves one selected reference to a record the intent can act on. */
function resolveItem(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: "set_monitoring" | "edit_media",
  reference: string,
): Resolved<SelectedRecord> {
  const identity = resolveMediaIdentity(invocation, reference, "items", intent);
  if (!identity.ok) {
    return identity;
  }
  const checked = checkItemKind(invocation, application, intent, identity.value.kind);
  return checked.ok
    ? { ok: true, value: { identity: identity.value, kind: checked.value } }
    : checked;
}

/**
 * Reads and rewrites every selected record.
 *
 * Records are read one at a time and each resource is read once, because two
 * references can name the same one — two seasons of a series, most obviously.
 * Every item's change is then written over the accumulated resource rather than
 * over a fresh copy, so the resource that is eventually sent carries all of
 * them; sending one rewrite per item would undo every change but the last.
 *
 * The records of a level whose monitoring is set in bulk — Lidarr's albums —
 * are instead collected into the one request that names them all.
 *
 * A reference that cannot be resolved or read fails that item alone. Blocking
 * the whole call would hide the outcome of every other item, and a bulk change
 * is explicitly not transactional. A change the application refuses, given as
 * `refused`, is the outcome of every item that can be acted on, unread.
 */
async function readItems(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: "set_monitoring" | "edit_media",
  references: readonly string[],
  changes: ItemChanges,
  refused?: ToolError,
): Promise<ReadItemsResult> {
  const profile = mediaApplicationProfiles[application];
  const items: ItemValidation[] = [];
  // Insertion-ordered, so the writes are sent in the order the caller's items
  // first named their resources.
  const rewritten = new Map<string, { resource: UpstreamResource; changed: boolean }>();
  const originals = new Map<string, UpstreamResource>();
  const guard = settledGuard(invocation, application);
  const monitored = intent === "set_monitoring" ? changes.changes.monitored : undefined;
  const bulk = monitored === undefined ? undefined : profile.childMonitoring;
  const bulkIds: number[] = [];
  const pendingRemovals = new Map<number, MediaError>();

  for (const reference of references) {
    const item = resolveItem(invocation, application, intent, reference);
    if (!item.ok) {
      items.push({ status: "error", reference, error: item.error });
      continue;
    }
    if (refused !== undefined) {
      items.push({ status: "error", reference, error: refused });
      continue;
    }
    const { identity, kind } = item.value;
    const resourcePath = recordResourcePath(kind, identity.id);

    let original = originals.get(resourcePath);
    if (original === undefined) {
      // Check the local id before reading even an apparent no-op, but
      // keep contention out of the read set of a recorded plan.
      if (invocation.mode === "apply" && bulk?.kind === kind && profile.importUnit === "album") {
        const target = kindProfiles.album.units.claimKey(identity.id);
        const check =
          invocation.onRelease && reserveAlbumMembership(invocation.state.downloadClaims, target);
        if (check?.release) invocation.onRelease?.(check.release);
        else pendingRemovals.set(identity.id, check?.error ?? mediaError("album", "conflict"));
      }
      try {
        original = await readRecordResource(
          invocation.adapter.client,
          application,
          kind,
          identity.id,
        );
      } catch (error) {
        items.push({ status: "error", reference, error: toolErrorForThrown(error, application) });
        continue;
      }
      originals.set(resourcePath, original);
    }

    const refusal = await guard.check(original, kind);
    if (refusal !== undefined) {
      items.push({ status: "error", reference, error: refusal });
      continue;
    }

    if (bulk !== undefined && bulk.kind === kind) {
      const changed = monitoredFlag(original) !== monitored;
      if (changed && !bulkIds.includes(identity.id)) {
        bulkIds.push(identity.id);
      }
      items.push({
        status: "ok",
        reference,
        kind,
        id: identity.id,
        // Only a record the request changes rests on it: one already in the
        // requested state is not named in it, and keeps its own outcome
        // whatever the request's is.
        resourcePath: changed ? bulk.route : resourcePath,
        resource: original,
        changed,
      });
      continue;
    }

    // Tags are resolved against the record as it currently stands upstream, so
    // naming the same record twice cannot add a tag against a list that already
    // includes it. A record that does not say which tags it has is refused
    // whole: the list sent back would erase the ones it left out.
    const currentTags = changesTags(changes) ? currentTagIds(original) : [];
    if (currentTags === undefined) {
      items.push({
        status: "error",
        reference,
        error: createToolError({
          code: "unexpected_response",
          message: `${application}: this record does not report its current tags in a form this server can read, so they cannot be changed`,
          application,
        }),
      });
      continue;
    }
    const base = rewritten.get(resourcePath)?.resource ?? original;
    const change = {
      kind,
      seasonNumber: identity.seasonNumber,
      changes: {
        ...changes.changes,
        ...(changesTags(changes) ? { tagIds: tagChangesFor(currentTags, changes) } : {}),
      },
    };
    const rewrite = rewriteResource(base, change);
    if (rewrite.status === "blocked") {
      items.push({ status: "error", reference, error: conflict(invocation, rewrite.reason) });
      continue;
    }

    // A second reference to one record finds it rewritten already, and still
    // rests on the write that does so.
    const alone = rewriteResource(original, change);
    rewritten.set(resourcePath, {
      resource: rewrite.resource,
      changed: rewrite.changed || (rewritten.get(resourcePath)?.changed ?? false),
    });
    items.push({
      status: "ok",
      reference,
      kind,
      id: identity.id,
      seasonNumber: identity.seasonNumber,
      resourcePath,
      resource: original,
      changed: rewrite.changed || (alone.status === "ok" && alone.changed),
    });
  }

  const writes: ResourceWrite[] = [...rewritten].map(([path, write]) => ({
    path,
    // A record write never carries add options back: sent with the options
    // it was read with, it would re-arm the actions clearing them marked done.
    payload: profile.pendingAddOptions ? withoutAddOptions(write.resource) : write.resource,
    changed: write.changed,
  }));
  if (bulk !== undefined && monitored !== undefined) {
    const select = (ids: readonly number[]): ResourceWrite => ({
      path: bulk.route,
      payload: bulk.body(ids, monitored),
      changed: ids.length > 0,
      confirm: async (client) => {
        // Only the records it asked about: a row the answer adds unasked says
        // nothing about what this request did.
        const reread = await bulk.readBack(client, application, ids);
        return new Set(
          reread
            .filter((record) => ids.includes(record.id) && monitoredFlag(record) === monitored)
            .map((record) => record.id),
        );
      },
    });
    writes.push({ ...select(bulkIds), monitoring: { ids: bulkIds, pendingRemovals, select } });
  }

  return { items, writes, guard };
}

/**
 * One observation per selected item, including the ones that failed.
 *
 * A failed item is fingerprinted too, and that is not bookkeeping: a plan
 * reports such an item as unchangeable and leaves it out of its predicted
 * effects, so if it became readable before the plan was applied, applying it
 * would mutate a record the plan said it would not touch. A key that is present
 * and different is exactly what makes that stale; a key that is simply absent
 * is not, because a plan makes no claim about what it never observed.
 */
function itemObservations(
  application: MediaApplication,
  items: readonly ItemValidation[],
): readonly ReadSetObservation[] {
  const profile = mediaApplicationProfiles[application];
  return items.map((item) => ({
    key: `media:${item.reference}`,
    value:
      item.status !== "ok"
        ? { unreadable: item.error.code }
        : // Where the pending-add guard reads a record's title, the title it is
          // filed under is part of what the plan rests on: one filed under
          // another since was guarded against a different title.
          profile.pendingAddOptions && item.kind !== profile.record.kind
          ? {
              ...recordState(application, item.resource, item.seasonNumber),
              [profile.record.field]: titleIdOf(item.resource, profile) ?? null,
            }
          : recordState(application, item.resource, item.seasonNumber),
  }));
}

/**
 * How many distinct records a selection names: a record named twice is one
 * record, changed once.
 */
function distinctRecords(items: readonly ItemValidation[]): readonly ValidatedItem[] {
  const seen = new Set<string>();
  return items.flatMap((item) => {
    const key =
      item.status === "ok" ? `${item.kind}:${item.id}:${item.seasonNumber ?? ""}` : undefined;
    if (item.status !== "ok" || key === undefined || seen.has(key)) {
      return [];
    }
    seen.add(key);
    return [item];
  });
}

function describeCount(items: readonly ItemValidation[]): string {
  return `${distinctRecords(items).length} record(s)`;
}

/** What a failed selection contributes to the read set: that it could not be read. */
function unreadable(error: ToolError): Readonly<Record<string, unknown>> {
  return { unreadable: error.code };
}

/**
 * One observation per selected file or record, including the ones that failed,
 * for the same reason {@link itemObservations} keeps them: a plan that reported
 * an item as unchangeable must not act on it after it became readable again.
 */
function itemObservationsFor(
  prefix: "media" | "file",
  items: readonly SelectedItem[],
  distinguishRepeats = false,
): readonly ReadSetObservation[] {
  // The plan comparison indexes observations by key. Repeated reads can
  // fail differently, so the last failure must not hide an earlier one.
  const seen = new Set<string>();
  return items.map((item, index) => {
    const key = `${prefix}:${item.reference}`;
    const repeated = distinguishRepeats && seen.has(key);
    if (distinguishRepeats) seen.add(key);
    return { key: repeated ? `${key}:${index}` : key, value: item.observation };
  });
}

/**
 * Counts each deletion once, however many references name the thing it acts
 * on; a file-metadata edit counts its references, as it always has.
 */
function describeSelection(items: readonly SelectedItem[], noun: string, deletion = true): string {
  const selected = items.filter((item) => item.error === undefined);
  const count = deletion
    ? new Set(selected.map((item) => item.requestPath ?? item.reference)).size
    : selected.length;
  return `${count} ${noun}(s)`;
}

/**
 * Validates a monitoring or metadata change before anything is written.
 *
 * The dependency reads happen once for the whole call and block it on failure,
 * because a profile that does not exist is not one item's problem; the
 * per-record reads happen per item and fail only that item. A title whose add
 * is still being applied blocks the call too, as {@link settledGuard} says.
 */
async function readItemPreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "set_monitoring" | "edit_media" }>,
): Promise<PreconditionRead> {
  const profile = mediaApplicationProfiles[application];
  // Advice about an argument is for the items that can be acted on. Where some
  // cannot, each item carries its own refusal; where none can, the arguments
  // are not read at all.
  const actionable = intent.items.filter(
    (reference) => resolveItem(invocation, application, intent.intent, reference).ok,
  ).length;
  const refused =
    intent.intent === "edit_media"
      ? checkEditFields(invocation, application, intent.changes)
      : undefined;
  if (refused !== undefined && actionable === intent.items.length) {
    return blocked(refused);
  }

  const requests: DependencyRequest[] = [];
  const changes: RecordChanges =
    intent.intent === "set_monitoring"
      ? { monitored: intent.monitored }
      : {
          monitored: intent.changes.monitored,
          monitorNewItems: intent.changes.monitorNewItems,
          seriesType: intent.changes.seriesType,
          minimumAvailability: intent.changes.minimumAvailability,
        };

  if (intent.intent === "edit_media" && refused === undefined && actionable > 0) {
    if (intent.changes.qualityProfile !== undefined) {
      requests.push({
        token: intent.changes.qualityProfile,
        kind: "quality_profile",
        property: "qualityProfile",
      });
    }
    if (intent.changes.metadataProfile !== undefined) {
      requests.push({
        token: intent.changes.metadataProfile,
        kind: "metadata_profile",
        property: "metadataProfile",
      });
    }
    if (intent.changes.rootFolder !== undefined) {
      requests.push({
        token: intent.changes.rootFolder,
        kind: "root_folder",
        property: "rootFolder",
      });
    }
    for (const token of intent.changes.tags?.add ?? []) {
      requests.push({ token, kind: "tag", property: "tags.add" });
    }
    for (const token of intent.changes.tags?.remove ?? []) {
      requests.push({ token, kind: "tag", property: "tags.remove" });
    }
  }

  const dependencies = await readDependencies(invocation, application, requests);
  if (!dependencies.ok) {
    return blocked(dependencies.error);
  }

  const found = (property: string): readonly number[] =>
    dependencies.value
      .filter((entry) => entry.request.property === property)
      .map((entry) => entry.record.id);
  const rootFolder = dependencies.value.find((entry) => entry.request.property === "rootFolder");
  const rootFolderPath = rootFolder?.record.name;
  const qualityProfileId = found("qualityProfile")[0];
  const metadataProfileId = found("metadataProfile")[0];

  const itemChanges: ItemChanges = {
    changes: {
      ...changes,
      ...(qualityProfileId === undefined ? {} : { qualityProfileId }),
      ...(metadataProfileId === undefined ? {} : { metadataProfileId }),
      ...(rootFolderPath === undefined ? {} : { rootFolderPath }),
    },
    addTags: found("tags.add"),
    removeTags: found("tags.remove"),
  };

  const read = await readItems(
    invocation,
    application,
    intent.intent,
    intent.items,
    itemChanges,
    refused,
  );
  const refusal = read.guard.refusal();
  if (refusal !== undefined) {
    return blocked(refusal);
  }
  const context: ItemsContext = {
    kind: contextKind,
    form: "items",
    intent: intent.intent,
    items: read.items,
    writes: read.writes,
    warnings:
      rootFolder === undefined
        ? []
        : [
            "each record this change re-points is filed under the new root folder; no file is moved on disk by this change",
            // The move job such an application queues on the update is sent
            // without moving files: it leaves them, and still re-points the
            // file records it finds under the old folder at the new one.
            ...(profile.recordWriteQueuesMove
              ? [
                  `the application's queued move job leaves the files where they are, but records the ${profile.file.kind.replaceAll("_", " ")}s of the re-pointed ${profile.record.kind} record(s) under the new folder, if the old folder exists`,
                ]
              : []),
          ],
    effectsOf: (items) => describeEffects(application, intent, items, metadataProfileId),
  };

  return {
    status: "ok",
    validated: context,
    observations: [
      ...dependencyObservations(dependencies.value),
      ...itemObservations(application, read.items),
      ...read.guard.observations(),
    ],
    claims: read.guard.claims(),
  };
}

/**
 * The effects a monitoring or metadata change requests.
 *
 * One effect per named change rather than one per call, because "change the
 * quality profile" and "change the root folder" are different consequences and
 * a plan that merged them would disclose less than it knows.
 */
function describeEffects(
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "set_monitoring" | "edit_media" }>,
  items: readonly ItemValidation[],
  metadataProfileId?: number,
): readonly Effect[] {
  const scope = describeCount(items);
  const profile = mediaApplicationProfiles[application];
  // Every title record this call sends back queues the application's move job,
  // whatever changed on it, so the plan says so for exactly those it will send.
  const titlesWritten = distinctRecords(items).filter(
    (item) => item.changed && item.kind === profile.record.kind,
  ).length;
  const queuedMoves =
    profile.recordWriteQueuesMove && titlesWritten > 0
      ? [
          effect(
            application,
            `queue the application's move job for ${titlesWritten} ${profile.record.kind} record(s), as it does on every ${profile.record.kind} update; this change does not ask it to move any file`,
          ),
        ]
      : [];
  if (intent.intent === "set_monitoring") {
    return [
      effect(application, `${intent.monitored ? "monitor" : "stop monitoring"} ${scope}`),
      ...queuedMoves,
    ];
  }

  const changes = intent.changes;
  const effects: Effect[] = [];
  if (changes.monitored !== undefined) {
    effects.push(
      effect(application, `${changes.monitored ? "monitor" : "stop monitoring"} ${scope}`),
    );
  }
  if (changes.qualityProfile !== undefined) {
    effects.push(effect(application, `change the quality profile of ${scope}`));
  }
  if (changes.metadataProfile !== undefined) {
    effects.push(effect(application, `change the metadata profile of ${scope}`));
    // A title whose metadata profile changes is refreshed against its metadata
    // source under the new profile, which decides the records below it the
    // library holds: Lidarr's `ArtistEditedService` queues `RefreshArtist`.
    const refreshed = distinctRecords(items).filter(
      (item) =>
        item.kind === profile.record.kind && item.resource.metadataProfileId !== metadataProfileId,
    ).length;
    const level = profile.children[0]?.kind;
    if (profile.metadataProfiles && refreshed > 0 && level !== undefined) {
      effects.push(
        effect(
          application,
          `refresh ${refreshed} ${profile.record.kind} record(s) whose metadata profile changes, which can change which ${level}s the library holds`,
        ),
      );
    }
  }
  if (changes.monitorNewItems !== undefined) {
    effects.push(
      effect(application, `set the new-item monitoring of ${scope} to ${changes.monitorNewItems}`),
    );
  }
  if (changes.rootFolder !== undefined) {
    effects.push(
      effect(application, `re-point ${scope} at a different root folder without moving files`),
    );
  }
  if (changes.seriesType !== undefined) {
    effects.push(effect(application, `set the series type of ${scope} to ${changes.seriesType}`));
  }
  if (changes.minimumAvailability !== undefined) {
    effects.push(
      effect(
        application,
        `set the minimum availability of ${scope} to ${changes.minimumAvailability}`,
      ),
    );
  }
  if ((changes.tags?.add ?? []).length > 0 || (changes.tags?.remove ?? []).length > 0) {
    effects.push(effect(application, `change the tags of ${scope}`));
  }
  return [...effects, ...queuedMoves];
}

/* -------------------------------------------------------------------------- */
/* delete_media                                                                */
/* -------------------------------------------------------------------------- */

/** Use the claimed artist, even if an album lookup would name another. */
function fileDeletionFor(
  guard: SettledGuard,
  profile: MediaApplicationProfile,
  resource: UpstreamResource,
  kind: MediaRecordKind,
  files: readonly (readonly [number, unknown])[] | undefined,
): FileDeletion | undefined {
  const child = kind !== profile.record.kind;
  const artistId = child ? titleIdOf(resource, profile) : resource.id;
  if (artistId === undefined) return undefined;
  const title = guard.title(artistId);
  if (!title) return undefined;
  const { key: artistKey, folder } = title;
  if (!child) return { artistKey, artistId, folder };
  const albumKey = titleClaim(profile, resource, kind);
  if (!albumKey || !files) return undefined;
  return {
    artistKey,
    artistId,
    folder,
    albumKey,
    albumId: resource.id,
    filePaths: files.map(([, path]) => path),
  };
}

/**
 * Validates a deletion before anything is removed.
 *
 * The current state of every selected record is read, and what is fingerprinted
 * is what the plan discloses: the title being removed and how much data is
 * under it. A record that grew files between planning and applying therefore
 * makes the plan stale rather than quietly taking more than the plan said it
 * would.
 */
async function readDeletePreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "delete_media" }>,
): Promise<PreconditionRead> {
  const choices: DeletionChoices = {
    deleteFiles: intent.deleteFiles,
    addImportListExclusion: intent.addImportListExclusion,
  };
  const profile = mediaApplicationProfiles[application];
  // Only a deletion that asked for the files, of an application that deletes
  // them after answering, has files whose deletion nothing here can confirm.
  const unconfirmedFiles = choices.deleteFiles && profile.recordFileDeletion === "after_answer";
  // Only writes under the per-artist claim participate in the add guard.
  const guardAdds = unconfirmedFiles && profile.pendingAddOptions;
  if (guardAdds) invocation.titleWrite?.beginDeletionRead();
  const reservations = new Map<string, ToolError | undefined>();
  const checkedImports = new WeakSet<PendingOutcome>();
  // Different references can name the same resource. Every read must
  // establish the same target for their one deletion, even in plan mode.
  const guardedReads = new Map<string, { attempted: number; targets: object[] }>();
  const items: SelectedItem[] = [];
  const requests = new Map<string, PendingRequest>();
  const selectedKinds = new Set<MediaRecordKind>();
  // The titles selected themselves, and the titles of the records selected
  // under one, to refuse a selection naming both. A title is counted from its
  // reference, before it is read, so one whose read fails still counts.
  const selectedTitles = new Set<number>();
  const childTitles = new Set<number>();
  // The selected titles whose own read failed, by that read's failure.
  const unreadTitles = new Map<number, ToolError>();
  // A record below a title whose own record names no title, and one whose read
  // established neither its title nor that it is gone.
  let unfiledChild = false;
  let unreadChild: ToolError | undefined;
  const guard = settledGuard(invocation, application, false);

  for (const reference of intent.items) {
    const identity = resolveMediaIdentity(invocation, reference, "items", "delete_media");
    if (!identity.ok) {
      items.push({ reference, error: identity.error, observation: unreadable(identity.error) });
      continue;
    }
    const checked = checkItemKind(invocation, application, "delete_media", identity.value.kind);
    if (!checked.ok) {
      items.push({ reference, error: checked.error, observation: unreadable(checked.error) });
      continue;
    }

    const child = levelOf(profile, checked.value) !== undefined;
    if (checked.value === profile.record.kind) {
      selectedTitles.add(identity.value.id);
    }

    const resourcePath = recordResourcePath(checked.value, identity.value.id);
    const target =
      profile.importUnit !== "album"
        ? undefined
        : child
          ? kindProfiles.album.units.claimKey(identity.value.id)
          : folderTarget(application, identity.value.id);
    // An album can move to another artist after the import's last read.
    // Even an artist deletion that keeps files can remove that album.
    const excludeAllImports = !child || choices.deleteFiles;
    // Refresh pending imports before reading what the deletion would take.
    // Each distinct record stays reserved until this claim attempt ends.
    if (target !== undefined && invocation.mode === "apply" && !reservations.has(resourcePath)) {
      const { clock, downloadClaims: claims } = invocation.state;
      const held =
        invocation.onRelease &&
        (await reserveLibraryRemoval(
          { clock, claims, checked: checkedImports },
          invocation.adapter,
          target,
          excludeAllImports,
        ));
      if (held?.ok) {
        invocation.onRelease?.(() => claims.release(held.owner));
        reservations.set(resourcePath, undefined);
      } else {
        const advice =
          held?.error?.remediation ?? "Wait for competing writes and imports to finish.";
        reservations.set(resourcePath, {
          ...conflict(
            invocation,
            "the record or files could not be reserved for deletion, so nothing was sent for this record",
          ),
          ...held?.error,
          remediation: `${advice} Then make a new deletion call naming only this refused record.`,
        });
      }
    }
    if (guardAdds) {
      const reads = guardedReads.get(resourcePath) ?? { attempted: 0, targets: [] };
      reads.attempted += 1;
      guardedReads.set(resourcePath, reads);
    }
    let resource: UpstreamResource;
    try {
      resource = await readRecordResource(
        invocation.adapter.client,
        application,
        checked.value,
        identity.value.id,
      );
      if (guardAdds && resource.id !== identity.value.id) {
        throw new UpstreamError("unexpected-response", { application, operation: resourcePath });
      }
    } catch (error) {
      const failure = toolErrorForThrown(error, application);
      // A 404 establishes that the record is gone, and so under no title.
      if (child && !(isUpstreamError(error) && error.kind === "not-found")) {
        unreadChild ??= failure;
      }
      if (checked.value === profile.record.kind) {
        unreadTitles.set(identity.value.id, failure);
      }
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }
    if (child) {
      const titleId = titleIdOf(resource, profile);
      if (titleId === undefined) {
        // Nothing is sent for it either way; it refuses the whole selection
        // only where the selection also names a title its deletion could reach.
        unfiledChild = true;
        const failure = createToolError({
          code: "unexpected_response",
          message: `${application}: this record could not be read as under any ${profile.record.kind}, and nothing was sent for it`,
          application,
        });
        items.push({ reference, error: failure, observation: unreadable(failure) });
        continue;
      }
      childTitles.add(titleId);
    }
    const unclaimed = await guard.check(resource, checked.value);
    if (unclaimed !== undefined) {
      items.push({ reference, error: unclaimed, observation: unreadable(unclaimed) });
      continue;
    }

    // A record files are grouped under has no folder of its own to observe, so
    // where the profile observes deletion paths, the files it would take are
    // observed instead, each where it is written to be: one moved since the
    // plan must not be deleted from where it now is.
    let files: readonly (readonly [number, unknown])[] | undefined;
    if (choices.deleteFiles && profile.deletionObservesPath) {
      let paths: readonly unknown[];
      if (checked.value === profile.file.parent.kind) {
        try {
          // By id, so the same files listed in another order are the same files.
          const held = [
            ...(await readParentFiles(invocation.adapter.client, application, identity.value.id)),
          ].sort((left, right) => left.id - right.id);
          files = held.map((file) => [file.id, file.path]);
          paths = held.map((file) => file.path);
        } catch (error) {
          const failure = toolErrorForThrown(error, application);
          items.push({ reference, error: failure, observation: unreadable(failure) });
          continue;
        }
      } else {
        paths = [resource.path];
      }
      // A path the plan cannot observe is not observed as absent: the files
      // under it could be anywhere, so the deletion is refused instead.
      if (!paths.every(namesPath)) {
        const failure = unlocatedFiles(application);
        items.push({ reference, error: failure, observation: unreadable(failure) });
        continue;
      }
    }

    const deletion = guardAdds
      ? fileDeletionFor(guard, profile, resource, checked.value, files)
      : undefined;
    if (guardAdds && deletion === undefined) {
      const failure = createToolError({
        code: "unexpected_response",
        message: `${application}: the ${checked.value} names no metadata identifier to guard against concurrent adds, and nothing was sent for it`,
        application,
      });
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }
    const reuseWarning = guardAdds
      ? child
        ? "Wait for file deletion to finish before re-adding this album, recreating its artist or reusing its files. Otherwise, new files could be deleted."
        : "Wait for folder deletion to finish before re-adding this artist or reusing the folder. Otherwise, new files there could be deleted."
      : undefined;
    // Two references naming the same record ask for one deletion, not two: the
    // second request would find nothing and report a failure for a record this
    // call had just removed itself.
    if (!requests.has(resourcePath)) {
      requests.set(resourcePath, {
        path: resourcePath,
        deletion,
        importConflict: reservations.get(resourcePath),
        recordDeletion:
          choices.deleteFiles || target === undefined
            ? undefined
            : excludeAllImports
              ? sourceBarriers(application, "import").shared
              : target,
        reuseWarning,
        send: (client) =>
          deleteRecordResource(client, resourcePath, recordDeletionQuery(application, choices)),
      });
    }
    const state = recordDeletionState(resource, choices, application);
    const observation = files === undefined ? state : { ...state, files };
    guardedReads.get(resourcePath)?.targets.push({ deletion, observation });
    items.push({
      reference,
      requestPath: resourcePath,
      observation,
      appliedWarnings: [
        choices.deleteFiles ? unconfirmedFileDeletion : filesLeftOnDisk,
        ...deletionCaveats(profile, checked.value, choices, unconfirmedFiles),
        ...(reuseWarning === undefined ? [] : [reuseWarning]),
      ],
    });
    selectedKinds.add(checked.value);
  }

  for (const { attempted, targets } of guardedReads.values()) {
    // With no request for this resource, each read reports its own failure.
    if (targets.length === 0) continue;
    if (
      attempted > 1 &&
      (targets.length !== attempted ||
        targets.some((target) => !isDeepStrictEqual(targets[0], target)))
    ) {
      return blocked(
        conflict(
          invocation,
          "repeated reads of one deletion target did not agree, and nothing was sent",
        ),
      );
    }
  }

  // A record whose title cannot be established could be under any title, so it
  // is never taken as unrelated. One whose read failed sends nothing itself,
  // and refuses a selection that also names a title its deletion could reach,
  // with the read's own failure, so whether retrying can help is kept. One
  // whose record names none sends nothing either, and refuses a selection
  // only where it names a title too.
  if (unreadChild !== undefined && selectedTitles.size > 0) {
    return blocked(unreadChild);
  }
  const refusal = guard.refusal();
  if (refusal !== undefined) {
    return blocked(refusal);
  }
  if (unfiledChild && selectedTitles.size > 0) {
    return blocked(
      createToolError({
        code: "unexpected_response",
        message: `${application}: a record this selection names could not be read as under any ${profile.record.kind}, so whether the selection also names its ${profile.record.kind} cannot be checked, and nothing was sent`,
        application,
      }),
    );
  }
  // Deleting a title deletes everything under it, so a selection naming both
  // would depend on which request went first: the title's would remove the
  // record under it, and that record's own deletion — with whatever exclusion
  // it asked for — would then fail. It is refused whole, nothing sent, for the
  // caller to name one or the other. A title whose own read failed refuses it
  // with that failure instead, so whether retrying can help is kept, whichever
  // of the overlapping titles it is.
  const overlaps = [...childTitles].filter((id) => selectedTitles.has(id));
  if (overlaps.length > 0) {
    // A title's own read, or the read of it made for a record under it.
    const unread = overlaps
      .map((id) => unreadTitles.get(id) ?? guard.unread(id))
      .find((error) => error !== undefined);
    if (unread !== undefined) {
      return blocked(unread);
    }
    return blocked(
      invalid(
        invocation,
        `this selection names a ${profile.record.kind} and records under it; deleting the ${profile.record.kind} deletes them too, so name one or the other`,
      ),
    );
  }

  const effectsOf = (removed: readonly SelectedItem[]): readonly Effect[] => {
    const scope = describeSelection(removed, "record");
    return [
      effect(application, `remove ${scope} from the library`, "destructive"),
      ...(!choices.deleteFiles
        ? []
        : unconfirmedFiles
          ? [
              effect(
                application,
                `request that the application delete the files of ${scope} from disk after it answers; this server cannot confirm that they are deleted`,
                "destructive",
              ),
            ]
          : [effect(application, `delete the files of ${scope} from disk`, "destructive")]),
      ...(choices.addImportListExclusion
        ? [effect(application, `exclude ${scope} from future import-list additions`)]
        : []),
    ];
  };

  const titleKind = profile.record.kind;
  const warnings = [
    !choices.deleteFiles
      ? "the library records are removed and their files are left on disk"
      : unconfirmedFiles
        ? "the application deletes the files of the selected records after it answers, on a background task whose failure it only logs, so a successful deletion confirms the records are gone and nothing about their files"
        : "the files of the selected records are deleted from disk by this change",
    ...(unconfirmedFiles && selectedKinds.has(titleKind)
      ? [
          `the application skips deleting a ${titleKind}'s files when its folder is, or contains, another ${titleKind}'s folder`,
        ]
      : []),
    // A record below the title that is deleted without an exclusion is one the
    // title's next refresh finds in its metadata source again.
    ...(choices.addImportListExclusion
      ? []
      : [...selectedKinds]
          .filter((kind) => levelOf(profile, kind) !== undefined)
          .map(
            (kind) =>
              `a deleted ${kind} without an import-list exclusion returns at its ${titleKind}'s next refresh`,
          )),
  ];

  const context: RequestsContext = {
    kind: contextKind,
    form: "requests",
    intent: "delete_media",
    items,
    requests: [...requests.values()],
    // The result reports each record removed on its own item, so the call's
    // wording, which no refused or failed record may borrow, is the plan's.
    warnings: [],
    planWarnings: warnings,
    effectsOf,
  };

  return {
    status: "ok",
    validated: context,
    observations: itemObservationsFor("media", items, guardAdds),
    claims: guard.claims(),
  };
}

/** Whether an upstream value names a path at all: a string that is not blank. */
function namesPath(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The refusal of a deletion whose files a plan cannot locate, because the
 * instance reports no path for them.
 */
function unlocatedFiles(application: MediaApplication): ToolError {
  return createToolError({
    code: "unexpected_response",
    message: `${application}: the instance reports no path for files this deletion would take, so where they are cannot be checked, and nothing was sent for it`,
    application,
  });
}

/**
 * What a record deletion that asked for its files reports once it succeeded.
 * Sonarr and Lidarr delete them only after answering, and even where Radarr's
 * profile says it deletes them first, the answer to the deletion is all this
 * server observes, so for every application the item says only that the
 * deletion was requested.
 */
const unconfirmedFileDeletion =
  "the record was removed; deletion of its files was requested and is unconfirmed";

/** What a record deletion that kept its files reports once it succeeded. */
const filesLeftOnDisk = "the record was removed; its files were left on disk";

/**
 * What else one removed record reports, so a direct apply and a replay of its
 * receipt say what its plan did: that a record below the title deleted without
 * an exclusion returns at the title's next refresh, and that an application
 * deleting a title's files after answering skips a folder it shares.
 */
function deletionCaveats(
  profile: MediaApplicationProfile,
  kind: MediaRecordKind,
  choices: DeletionChoices,
  unconfirmedFiles: boolean,
): readonly string[] {
  const title = profile.record.kind;
  if (kind === title) {
    return unconfirmedFiles
      ? [
          `the application skips deleting this ${title}'s files when its folder is, or contains, another ${title}'s folder`,
        ]
      : [];
  }
  return choices.addImportListExclusion || levelOf(profile, kind) === undefined
    ? []
    : [
        `the ${kind} returns at its ${title}'s next refresh, since no import-list exclusion was added`,
      ];
}

/* -------------------------------------------------------------------------- */
/* update_file_metadata and delete_file                                        */
/* -------------------------------------------------------------------------- */

interface FileIdentity {
  readonly kind: MediaFileKind;
  readonly id: number;
}

/**
 * Turns one media-file reference back into the identity it stands for.
 *
 * A file is its own reference kind, so the dispatcher has already refused a
 * media reference supplied where a file belongs. What is checked here is what
 * only this tool knows: that the reference belongs to the instance being
 * written to, and that the file kind is one this application actually models.
 */
function resolveFileIdentity(
  invocation: OperationInvocation,
  application: MediaApplication,
  token: string,
): Resolved<FileIdentity> {
  const resolution = invocation.state.references.resolve(token, "media_file");
  if (!resolution.ok) {
    return {
      ok: false,
      error: toolErrorForReferenceFailure(resolution.reason, "media_file", application),
    };
  }

  // Checked against the media application this call resolved, not against the
  // invocation's own. The two agree today, because the media application is
  // narrowed from it — but this function exists to validate a reference against
  // the library instance being written to, and that is the value that says which
  // one that is.
  const entry = resolution.entry;
  if (!entry.applications.includes(application)) {
    return {
      ok: false,
      error: invalid(
        invocation,
        `this file reference belongs to ${entry.applications.join(" and ")}, and this call addressed ${application}`,
      ),
    };
  }
  if (entry.payload.kind !== "domain") {
    return { ok: false, error: invalid(invocation, "this file reference does not name a file") };
  }

  const kind = entry.payload.snapshot.detail?.kind;
  if (!isMediaFileKind(kind)) {
    return { ok: false, error: invalid(invocation, "this file reference does not name a file") };
  }
  if (fileApplications[kind] !== application) {
    return {
      ok: false,
      error: unsupported(
        invocation,
        `this application has no ${kind.replaceAll("_", " ")} records`,
        "This application cannot act on that file.",
      ),
    };
  }

  const upstreamId = entry.payload.snapshot.upstreamId;
  if (!/^\d+$/u.test(upstreamId)) {
    return {
      ok: false,
      error: invalid(invocation, "this file reference does not name a single file"),
    };
  }
  const id = Number(upstreamId);
  if (!Number.isSafeInteger(id)) {
    return {
      ok: false,
      error: invalid(invocation, "this file reference does not name a single file"),
    };
  }
  return { ok: true, value: { kind, id } };
}

interface SelectedFile {
  readonly reference: string;
  readonly kind: MediaFileKind;
  readonly id: number;
  readonly parentId: number;
  readonly resource: FileResource;
}

interface ReadFilesResult {
  readonly items: readonly SelectedItem[];
  readonly selected: readonly SelectedFile[];
  /**
   * Every file whose parent is known, the refused ones too, so a selection is
   * grouped by every record it names and not only by the files it keeps.
   */
  readonly grouped: readonly { readonly kind: MediaFileKind; readonly parentId: number }[];
}

/**
 * Reads every selected file, failing one reference at a time.
 *
 * A reference that cannot be resolved or read fails that file alone, for the
 * same reason a record does: a bulk change is explicitly not transactional, and
 * blocking the call would hide the outcome of every other file.
 */
async function readFiles(
  invocation: OperationInvocation,
  application: MediaApplication,
  references: readonly string[],
  depends: FileDependency,
): Promise<ReadFilesResult> {
  const items: SelectedItem[] = [];
  const selected: SelectedFile[] = [];
  const grouped: { kind: MediaFileKind; parentId: number }[] = [];
  const observesPath =
    depends === "identity" && mediaApplicationProfiles[application].deletionObservesPath;

  for (const reference of references) {
    const identity = resolveFileIdentity(invocation, application, reference);
    if (!identity.ok) {
      items.push({ reference, error: identity.error, observation: unreadable(identity.error) });
      continue;
    }

    const { kind, id } = identity.value;
    let resource: FileResource;
    try {
      const read = depends === "identity" ? readDeletionFile : readFileResource;
      resource = await read(invocation.adapter.client, application, kind, id);
    } catch (error) {
      const failure = toolErrorForThrown(error, application);
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }

    const parentId = fileParentId(kind, resource);

    // Count the album even when this file must be refused for its path.
    if (parentId !== undefined) {
      grouped.push({ kind, parentId });
    }
    if (observesPath && !namesPath(resource.path)) {
      const failure = unlocatedFiles(application);
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }

    if (parentId === undefined) {
      const failure = conflict(
        invocation,
        "this file reports no parent record, so it cannot be grouped safely",
      );
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }

    selected.push({ ...identity.value, reference, parentId, resource });
    items.push({ reference, observation: fileState(identity.value.kind, resource, depends) });
  }

  return { items, selected, grouped };
}

/**
 * Refuses a selection upstream cannot process as one group.
 *
 * The file endpoints are organized around the record a file hangs off, so a
 * call spanning two of them is asking one handler for something it has no
 * single answer to. It is refused whole rather than split here, because
 * splitting it would decide on the caller's behalf which grouping they meant —
 * and this is the one place a mutation could silently act on more than what was
 * asked for.
 */
function checkSingleParent(
  invocation: OperationInvocation,
  selected: readonly { readonly kind: MediaFileKind; readonly parentId: number }[],
): ToolError | undefined {
  const kind = selected[0]?.kind;
  if (kind === undefined) {
    return undefined;
  }
  const parents = new Set(selected.map((file) => file.parentId));
  if (parents.size <= 1) {
    return undefined;
  }
  return invalid(
    invocation,
    `every file in one call must belong to the same ${fileParentKinds[kind]}; this call names ${parents.size}, so split it into one call per ${fileParentKinds[kind]}`,
  );
}

interface ResolvedFileChanges {
  readonly changes: FileChanges;
  readonly observations: readonly ReadSetObservation[];
}

/**
 * Turns the caller's names for a quality and languages into the instance's own
 * objects.
 *
 * Each list is read at most once per call and only when the intent names
 * something from it, and the resolved values join the read set — a plan
 * validated against a quality definition this instance has since removed must
 * not apply.
 */
async function readFileChanges(
  invocation: OperationInvocation,
  application: MediaApplication,
  changes: Extract<LibraryChangeIntent, { intent: "update_file_metadata" }>["changes"],
): Promise<Resolved<ResolvedFileChanges>> {
  const observations: ReadSetObservation[] = [];
  const observe = (property: string, option: NamedOption): void => {
    observations.push({
      key: `${property}:${option.name}`,
      value: { id: option.id, name: option.name },
    });
  };

  let quality: NamedOption | undefined;
  if (changes.quality !== undefined) {
    const options = await readQualityOptions(invocation.adapter.client, application);
    quality = matchOption(options, changes.quality);
    if (quality === undefined) {
      return {
        ok: false,
        error: invalid(invocation, `this instance defines no quality named “${changes.quality}”`),
      };
    }
    observe("quality", quality);
  }

  let languages: NamedOption[] | undefined;
  if (changes.languages !== undefined) {
    const options = await readLanguageOptions(invocation.adapter.client, application);
    languages = [];
    for (const name of changes.languages) {
      const matched = matchOption(options, name);
      if (matched === undefined) {
        return {
          ok: false,
          // Named, because a call listing several languages has to say which of
          // them the instance did not recognize.
          error: invalid(invocation, `this instance knows no language named “${name}”`),
        };
      }
      languages.push(matched);
      observe("language", matched);
    }
  }

  return {
    ok: true,
    value: {
      changes: {
        ...(quality === undefined ? {} : { quality }),
        ...(languages === undefined ? {} : { languages }),
        ...(changes.releaseGroup === undefined ? {} : { releaseGroup: changes.releaseGroup }),
      },
      observations,
    },
  };
}

/**
 * Validates a file-metadata update or a file deletion before anything is sent.
 *
 * The grouping check runs before any write is prepared, so a call that upstream
 * could not process safely reaches no request at all — not even for the files
 * that would have been fine on their own.
 */
async function readFilePreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "update_file_metadata" | "delete_file" }>,
): Promise<PreconditionRead> {
  const importConflict =
    intent.intent === "delete_file" ? reserveFileWrite(invocation, application) : undefined;
  const read = await readFiles(
    invocation,
    application,
    intent.files,
    intent.intent === "delete_file" ? "identity" : "metadata",
  );
  const grouping = checkSingleParent(invocation, read.grouped);
  if (grouping !== undefined) {
    return blocked(grouping);
  }

  // A file deletion is claimed by the title of the one record its files are
  // grouped under: a Lidarr track file's album's artist.
  const profile = mediaApplicationProfiles[application];
  const guard = settledGuard(invocation, application, false);
  const parentId = read.selected[0]?.parentId;
  if (intent.intent === "delete_file" && profile.pendingAddOptions && parentId !== undefined) {
    let parent: UpstreamResource;
    try {
      parent = await readRecordResource(
        invocation.adapter.client,
        application,
        profile.file.parent.kind,
        parentId,
      );
    } catch (error) {
      return blocked(toolErrorForThrown(error, application));
    }
    const unclaimed = await guard.check(parent, profile.file.parent.kind);
    if (unclaimed !== undefined) {
      return blocked(unclaimed);
    }
  }

  let resolved: ResolvedFileChanges = { changes: {}, observations: [] };
  if (intent.intent === "update_file_metadata") {
    const changes = await readFileChanges(invocation, application, intent.changes);
    if (!changes.ok) {
      return blocked(changes.error);
    }
    resolved = changes.value;
  }

  const requests = new Map<string, PendingRequest>();
  const items = read.items.map((item): SelectedItem => {
    const file = read.selected.find((candidate) => candidate.reference === item.reference);
    if (item.error !== undefined || file === undefined) {
      return item;
    }

    const path = fileResourcePath(file.kind, file.id);
    if (intent.intent === "delete_file") {
      if (!requests.has(path)) {
        requests.set(path, {
          path,
          importConflict,
          send: (client) => deleteFileResource(client, file.kind, file.id),
        });
      }
      return { ...item, requestPath: path, appliedWarnings: ["the file was deleted from disk"] };
    }

    const rewrite = rewriteFileResource(file.resource, resolved.changes);
    if (rewrite.status === "blocked") {
      const failure = conflict(invocation, rewrite.reason);
      return { ...item, error: failure, observation: unreadable(failure) };
    }
    if (!rewrite.changed) {
      return {
        ...item,
        warnings: ["this file already matched the requested metadata; nothing was sent for it"],
      };
    }
    if (!requests.has(path)) {
      requests.set(path, {
        path,
        send: (client) => writeResource(client, path, rewrite.resource),
      });
    }
    return { ...item, requestPath: path };
  });

  const context: RequestsContext = {
    kind: contextKind,
    form: "requests",
    intent: intent.intent,
    items,
    requests: [...requests.values()],
    warnings: [],
    planWarnings:
      intent.intent === "delete_file"
        ? ["the selected files are deleted from disk by this change"]
        : [],
    effectsOf: (changed) => {
      const scope = describeSelection(changed, "file", intent.intent === "delete_file");
      return intent.intent === "delete_file"
        ? [effect(application, `delete ${scope} from disk`, "destructive")]
        : fileChangeEffects(application, intent.changes, scope);
    },
  };

  return {
    status: "ok",
    validated: context,
    observations: [...resolved.observations, ...itemObservationsFor("file", items)],
    claims: guard.claims(),
  };
}

/** One effect per named file-metadata change, for the same reason records get one. */
function fileChangeEffects(
  application: MediaApplication,
  changes: Extract<LibraryChangeIntent, { intent: "update_file_metadata" }>["changes"],
  scope: string,
): readonly Effect[] {
  const effects: Effect[] = [];
  if (changes.quality !== undefined) {
    effects.push(effect(application, `set the recorded quality of ${scope} to ${changes.quality}`));
  }
  if (changes.languages !== undefined) {
    effects.push(effect(application, `set the recorded languages of ${scope}`));
  }
  if (changes.releaseGroup !== undefined) {
    effects.push(effect(application, `set the recorded release group of ${scope}`));
  }
  return effects;
}

/* -------------------------------------------------------------------------- */
/* rename and move_media                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The most files one rename may cover.
 *
 * Two constraints meet here and only one ceiling satisfies both. An apply may
 * touch only files its plan disclosed, so the disclosure cannot be truncated —
 * a preview that listed twenty of two hundred paths and then renamed all two
 * hundred would be a preview in name only. And a result has to stay bounded, so
 * the disclosure cannot be unlimited either. So a record with more files than
 * this is refused, with the narrower selection that will fit, rather than
 * previewed in part. The ceiling is the one every other bulk mutation is bounded
 * by, because it answers the same question about the same kind of result.
 */
const maxRenameProposals = maxBulkItems;

/**
 * Names every rename a preview proposes.
 *
 * The paths come from the instance rather than from a caller, and disclosing
 * them is the whole point of a preview. The list is complete because
 * {@link maxRenameProposals} already refused anything that would not fit: what
 * an apply sends is exactly what this listed.
 */
function describeProposals(
  proposals: readonly RenameProposal[],
  withhold: ConfiguredKeyCheck,
): readonly string[] {
  return proposals.map((proposal) => {
    const from =
      shownUpstream(proposal.existingPath, withhold) ?? "a path this instance did not report";
    const to = shownUpstream(proposal.newPath, withhold) ?? "a path this instance did not report";
    return `rename ${from} to ${to}`;
  });
}

/**
 * A name or path a rename discloses: exactly as the instance wrote it, so the
 * plan names exactly the record and files it acts on, unless it carries a
 * configured key. These are the operator's own library names and paths,
 * returned to that operator; hardening them further is one change for every
 * application.
 */
function shownUpstream(
  value: string | undefined,
  withhold: ConfiguredKeyCheck,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return withhold(value) ? withheldMarker(withhold) : value;
}

/**
 * Reads what a rename would do, without renaming anything.
 *
 * This reader *is* the preview: it asks the instance for the paths it proposes
 * and fingerprints exactly those, and the apply then sends the file identifiers
 * that came back here. A rename therefore cannot reach a file the plan did not
 * disclose, and a file that changed underneath the plan makes it stale.
 */
async function readRenamePreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "rename" }>,
): Promise<PreconditionRead> {
  const identity = resolveMediaIdentity(invocation, intent.media, "media", intent.intent);
  if (!identity.ok) {
    return blocked(identity.error);
  }
  const checked = checkItemKind(invocation, application, "rename", identity.value.kind);
  if (!checked.ok) {
    return blocked(checked.error);
  }

  // A season is read through its series. A record below the title — a Lidarr
  // album — is read as itself, and the preview is asked of its title narrowed
  // to it, because that is the one form the rename route takes.
  const profile = mediaApplicationProfiles[application];
  const child = levelOf(profile, checked.value) !== undefined;
  const readKind = checked.value === "season" ? "series" : checked.value;
  const resource = await readRecordResource(
    invocation.adapter.client,
    application,
    readKind,
    identity.value.id,
  );
  const titleId = child ? titleIdOf(resource, profile) : identity.value.id;
  if (titleId === undefined) {
    return blocked(
      conflict(invocation, `this record names no ${profile.record.kind} to rename its files under`),
    );
  }
  const guard = settledGuard(invocation, application, false);
  const unclaimed = await guard.check(resource, readKind);
  if (unclaimed !== undefined) {
    return blocked(unclaimed);
  }
  const busy = reserveFileWrite(invocation, application);
  const proposals = await readRenameProposals(invocation.adapter.client, application, {
    kind: child ? profile.record.kind : readKind,
    id: titleId,
    seasonNumber: identity.value.seasonNumber,
    childId: child ? identity.value.id : undefined,
  });
  if (busy && proposals.length) return blocked(busy);
  if (proposals.length > maxRenameProposals) {
    // A whole title's preview can be narrowed to one of the parts a rename may
    // select below it: a Sonarr series to a season, a Lidarr artist to an album.
    const narrower =
      checked.value !== profile.record.kind
        ? undefined
        : modelsSeasons(profile)
          ? "season"
          : profile.children.find((level) => acceptedKinds.rename.includes(level.kind))?.kind;
    return blocked(
      invalid(
        invocation,
        `this instance proposes ${proposals.length} renames for that selection and one call may disclose at most ${maxRenameProposals}${
          narrower === undefined ? "" : `; select a single ${narrower} instead`
        }`,
      ),
    );
  }

  const title =
    shownUpstream(recordTitle(resource), invocation.adapter.client.carriesConfiguredKey) ??
    "the selected record";
  const scope = `${proposals.length} file(s)`;
  const context: CommandContext = {
    kind: contextKind,
    form: "command",
    intent: "rename",
    reference: intent.media,
    workflow: "rename_files",
    ...(proposals.length === 0
      ? {}
      : {
          payload: renameCommandPayload(
            application,
            titleId,
            proposals.map((proposal) => proposal.fileId),
          ),
        }),
    warnings: [
      ...(proposals.length === 0
        ? ["this instance proposes no rename for the selected record"]
        : describeProposals(proposals, invocation.adapter.client.carriesConfiguredKey)),
    ],
    effects:
      proposals.length === 0
        ? []
        : [effect(application, `rename ${scope} of “${title}” on disk`, "destructive")],
  };

  return {
    status: "ok",
    validated: context,
    observations: [
      {
        key: `media:${intent.media}`,
        // A record below the title is renamed by a command addressed to its
        // title, so the title it is filed under is part of what the plan rests
        // on: one filed under another since would be renamed by another's.
        value: child
          ? { ...recordPathState(resource, "record"), [profile.record.field]: titleId }
          : recordPathState(resource, "record"),
      },
      {
        key: `rename:${intent.media}`,
        // Every proposal is fingerprinted, in the order the instance returned
        // them, because the plan disclosed exactly these paths and the apply
        // sends exactly these file identifiers.
        value: proposals.map((proposal) => [
          proposal.fileId,
          proposal.existingPath,
          proposal.newPath,
        ]),
      },
    ],
    claims: guard.claims(),
  };
}

/**
 * Validates a move before anything is moved.
 *
 * Neither path in the command is caller-authored: the source is where the
 * instance says the record is now, and the destination is a root folder from
 * the instance's own list. A record already under that root asks for nothing,
 * which is reported rather than sent — a move command for a record that is
 * already there is work an instance does not need to be given.
 */
async function readMovePreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "move_media" }>,
): Promise<PreconditionRead> {
  const identity = resolveMediaIdentity(invocation, intent.media, "media", intent.intent);
  if (!identity.ok) {
    return blocked(identity.error);
  }
  const checked = checkItemKind(invocation, application, "move_media", identity.value.kind);
  if (!checked.ok) {
    return blocked(checked.error);
  }

  const dependencies = await readDependencies(invocation, application, [
    { token: intent.rootFolder, kind: "root_folder", property: "rootFolder" },
  ]);
  if (!dependencies.ok) {
    return blocked(dependencies.error);
  }
  const destination = dependencies.value[0]?.record.name;
  if (destination === undefined) {
    return blocked(conflict(invocation, "this instance reported no usable root folder"));
  }

  const resource = await readRecordResource(
    invocation.adapter.client,
    application,
    checked.value,
    identity.value.id,
  );
  const sourcePath = typeof resource.path === "string" ? resource.path.trim() : "";
  if (sourcePath === "") {
    return blocked(
      conflict(invocation, "this record reports no current path, so it cannot be moved"),
    );
  }

  // The destination is composed the same way a root-folder edit composes one, so
  // a move and a re-point cannot disagree about where the record ends up. A
  // record already at that path asks for nothing.
  const destinationPath = relocatePath(sourcePath, destination);
  if (destinationPath === undefined) {
    return blocked(conflict(invocation, "this record's current path names no folder to move"));
  }
  const settled = destinationPath === sourcePath;
  const title = recordTitle(resource) ?? "the selected record";
  const context: CommandContext = {
    kind: contextKind,
    form: "command",
    intent: "move_media",
    reference: intent.media,
    workflow: "move_record",
    ...(settled
      ? {}
      : {
          payload: moveCommandPayload(application, {
            recordId: identity.value.id,
            sourcePath,
            destinationPath,
          }),
        }),
    warnings: settled
      ? ["this record is already under the selected root folder; nothing was sent for it"]
      : [
          "the application moves this record's files on disk; the move runs as a background command and the returned job reports its progress",
        ],
    effects: settled
      ? []
      : [
          effect(
            application,
            `move the files of “${title}” to the selected root folder`,
            "destructive",
          ),
        ],
  };

  return {
    status: "ok",
    validated: context,
    observations: [
      ...dependencyObservations(dependencies.value),
      { key: `media:${intent.media}`, value: recordPathState(resource, "location") },
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Preconditions and handler                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Reads everything an add, monitoring, or edit intent depends on.
 *
 * The dispatcher runs this before plan mode and again before apply mode, so it
 * is both the facts a plan is fingerprinted against and the immediate
 * current-state validation a direct apply performs. Nothing is written here.
 */
export const libraryChangePreconditions: PreconditionReader = async (invocation) => {
  const application = mediaApplicationOf(invocation);
  if (!application.ok) {
    return blocked(application.error);
  }
  const intent = parseIntent(invocation);
  if (!intent.ok) {
    return blocked(intent.error);
  }

  switch (intent.value.intent) {
    case "add_media":
      return readAddPreconditions(invocation, application.value, intent.value);
    case "set_monitoring":
    case "edit_media":
      return readItemPreconditions(invocation, application.value, intent.value);
    case "delete_media":
      return readDeletePreconditions(invocation, application.value, intent.value);
    case "update_file_metadata":
    case "delete_file":
      return readFilePreconditions(invocation, application.value, intent.value);
    case "rename":
      return readRenamePreconditions(invocation, application.value, intent.value);
    case "move_media":
      return readMovePreconditions(invocation, application.value, intent.value);
  }
};

/**
 * The titles an apply writes to, claimed for as long as it runs.
 *
 * Only an application that keeps an added title's pending add actions on its
 * record needs them, because only there can a write race what an add left
 * pending. For it, an add takes the claim of the title it creates or files
 * under, so two overlapping adds of one new artist's albums cannot both find
 * the artist absent and both create it; and a monitoring change, an edit, a
 * deletion, and a rename take one claim per title they touch — the artist an
 * artist reference names, the one an album reference is filed under, or the
 * one a track file's album is — so two writes to one artist, or a write and a
 * removal of it, run one after the other.
 *
 * The keys are read here, before they are held, and read again by the
 * precondition read under them, which reports the titles it decided on. Every
 * read here is therefore advisory: each record is read once, and one that
 * cannot be read claims nothing, leaving the read under the claims to decide
 * and to report the failure. Items are looked up a few at a time, and their
 * keys are returned in item order, whichever read answers first.
 */
export const libraryChangeClaims: ClaimReader = async (invocation) => {
  const application = mediaApplicationOf(invocation);
  if (!application.ok || !mediaApplicationProfiles[application.value].pendingAddOptions) {
    return [];
  }
  const intent = parseIntent(invocation);
  if (!intent.ok) {
    return [];
  }
  const profile = mediaApplicationProfiles[application.value];
  const reads = new Map<string, Promise<UpstreamResource | undefined>>();
  const read = (kind: MediaRecordKind, id: number): Promise<UpstreamResource | undefined> => {
    const path = recordResourcePath(kind, id);
    let answer = reads.get(path);
    if (answer === undefined) {
      answer = readRecordResource(invocation.adapter.client, application.value, kind, id).catch(
        () => undefined,
      );
      reads.set(path, answer);
    }
    return answer;
  };

  const claimOfRecord = async (
    kind: MediaRecordKind,
    record: UpstreamResource | undefined,
  ): Promise<string | undefined> => {
    const titleId = record === undefined ? undefined : titleIdOf(record, profile);
    const title =
      kind === profile.record.kind
        ? record
        : titleId === undefined
          ? undefined
          : await read(profile.record.kind, titleId);
    return title === undefined ? undefined : titleClaim(profile, title);
  };
  // The kinds the intent accepts, as its precondition read checks them, so an
  // item it refuses by its kind claims nothing.
  const recordClaim =
    (wanted: RecordIntent) =>
    async (reference: string): Promise<string | undefined> => {
      const identity = resolveMediaIdentity(invocation, reference, "items", wanted);
      const checked = identity.ok
        ? checkItemKind(invocation, application.value, wanted, identity.value.kind)
        : undefined;
      if (!identity.ok || checked === undefined || !checked.ok) {
        return undefined;
      }
      return claimOfRecord(checked.value, await read(checked.value, identity.value.id));
    };
  // A file is claimed by the title of the record its files are grouped under.
  const fileClaim = async (reference: string): Promise<string | undefined> => {
    const identity = resolveFileIdentity(invocation, application.value, reference);
    if (!identity.ok) {
      return undefined;
    }
    const file = identity.value;
    const body = await readDeletionFile(
      invocation.adapter.client,
      application.value,
      file.kind,
      file.id,
    ).catch(() => undefined);
    const parentId = fileParentId(file.kind, body);
    const kind = profile.file.parent.kind;
    return parentId === undefined ? undefined : claimOfRecord(kind, await read(kind, parentId));
  };

  switch (intent.value.intent) {
    case "set_monitoring":
      return claimsInBatches(intent.value.items, recordClaim("set_monitoring"));
    case "edit_media":
      return claimsInBatches(intent.value.items, recordClaim("edit_media"));
    case "delete_media":
      return claimsInBatches(intent.value.items, recordClaim("delete_media"));
    case "rename":
      return claimsInBatches([intent.value.media], recordClaim("rename"));
    case "delete_file":
      return claimsInBatches(intent.value.files, fileClaim);
    case "add_media":
      return addClaims(invocation, application.value, intent.value.lookup);
    case "update_file_metadata":
    case "move_media":
      return [];
  }
};

/**
 * Looks up each reference's claim a few at a time, and returns the keys in
 * reference order, whichever read answers first. Every lookup settles rather
 * than rejects, so a batch never abandons a read still in flight.
 */
async function claimsInBatches(
  references: readonly string[],
  claimOf: (reference: string) => Promise<string | undefined>,
): Promise<readonly string[]> {
  const keys: string[] = [];
  for (let index = 0; index < references.length; index += claimConcurrency) {
    const found = await Promise.all(references.slice(index, index + claimConcurrency).map(claimOf));
    keys.push(...found.filter((key) => key !== undefined));
  }
  return keys;
}

/**
 * The claim an add is expected to need: the title a title lookup names, or the
 * one a child lookup's candidate nests, read from the lookup. Advisory, as
 * every read here is: a lookup that fails claims nothing, and the read under
 * the claims decides.
 */
async function addClaims(
  invocation: OperationInvocation,
  application: MediaApplication,
  lookup: string,
): Promise<readonly string[]> {
  const profile = mediaApplicationProfiles[application];
  const identity = resolveLookupIdentity(invocation, lookup);
  if (!identity.ok || lookupApplications[identity.value.kind] !== application) {
    return [];
  }
  const { kind, metadataId } = identity.value;
  const record = lookupProfiles[kind].record;
  if (record === profile.record.kind) {
    return [titleLockKey(record, metadataId)];
  }
  const child = profile.childAdd;
  if (child?.kind !== record) {
    return [];
  }
  const candidate = await readLookupCandidate(
    invocation.adapter.client,
    application,
    kind,
    metadataId,
  ).catch(() => undefined);
  const nested = candidate === undefined ? undefined : nestedTitleId(child, candidate);
  if (nested !== undefined && invocation.titleWrite !== undefined) {
    invocation.titleWrite.rememberParent(titleLockKey(record, metadataId), nested.id);
  }
  return nested === undefined ? [] : [titleLockKey(profile.record.kind, nested.id)];
}

/** How many items' claims are looked up at once. */
const claimConcurrency = 4;

function itemOutcome(
  reference: string,
  error: ToolError | undefined,
  warnings: readonly string[],
): ItemOutcome {
  return {
    reference,
    status: error === undefined ? "ok" : "error",
    warnings: [...warnings],
    ...(error === undefined ? {} : { error }),
  };
}

/** The failure of a sent write whose effect is not known, with what to do about it. */
function unknownOutcome(failure: ToolError, intent: LibraryChangeContext["intent"]): ToolError {
  return withUnknownOutcomeAdvice(failure, "arr_library_change", intent);
}

/** The failure of a sent write, which only some codes show to have had no effect. */
function sentFailure(failure: ToolError, intent: LibraryChangeContext["intent"]): ToolError {
  return toolErrorProvesNoEffect(failure.code) ? failure : unknownOutcome(failure, intent);
}

interface AppliedItems {
  readonly outcomes: readonly ItemOutcome[];
  /**
   * What this call requested, of the items whose request was accepted or lost
   * its answer. Nothing was changed for the others: nothing was sent for them,
   * or the application refused it.
   */
  readonly effects: readonly Effect[];
  /**
   * The failure, if any, that leaves this mutation's outcome unknown.
   *
   * Only a failed *write* can qualify, and only one that does not prove the
   * instance ignored it — a timeout, a lost connection. An item that failed
   * while its current state was being read sent nothing at all, so it is
   * reported per item and must not settle the receipt as unknown: that would
   * close a mutation nothing was sent for to any later retry.
   */
  readonly unresolved?: ToolError | undefined;
  /**
   * How many upstream writes the application accepted, whatever a later re-read
   * of them showed.
   *
   * Counted rather than inferred from the items, because an item that already
   * matched reports success although nothing was sent for it.
   */
  readonly accepted: number;
}

/**
 * The dispatcher already holds every artist lock. Reserve the albums in
 * the bulk request through its confirmation read, never waiting for another
 * holder to release a claim. A busy album fails alone. Neither the plan
 * nor its observations depend on this process's current reservations.
 */
async function applyItems(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: ItemsContext,
): Promise<AppliedItems> {
  const batch = context.writes.find(
    (write) => write.monitoring && (write.changed || write.monitoring.pendingRemovals.size),
  );
  if (!batch?.monitoring || mediaApplicationProfiles[application].importUnit !== "album") {
    return sendItems(invocation, application, context);
  }
  const { clock, downloadClaims: claims } = invocation.state;
  const checked = new WeakSet<PendingOutcome>();
  const owners: string[] = [];
  const failures = new Map<number, ToolError>();
  const ids: number[] = [];
  try {
    const { ids: changed, pendingRemovals } = batch.monitoring;
    for (const id of new Set([...changed, ...pendingRemovals.keys()])) {
      const target = kindProfiles.album.units.claimKey(id);
      const pending = pendingRemovals.get(id);
      const held = pending
        ? { ok: false as const, error: pending }
        : await reserveImportTarget({ clock, claims, checked }, invocation.adapter, target, []);
      if (held.ok) {
        owners.push(held.owner);
        ids.push(id);
      } else {
        const advice =
          held.error?.remediation ?? "Wait for competing writes and imports to finish.";
        failures.set(id, {
          ...conflict(invocation, "this album could not be reserved for a monitoring change"),
          ...held.error,
          remediation: `${advice} Make a new monitoring call naming only the refused albums. Repeating a partially successful batch returns its existing receipt.`,
        });
      }
    }
    const selected = batch.monitoring.select(ids);
    return await sendItems(invocation, application, {
      ...context,
      writes: context.writes.map((write) => (write === batch ? selected : write)),
      items: context.items.map((item) => {
        if (item.status === "error" || item.kind !== "album") return item;
        const error = failures.get(item.id);
        return error ? { status: "error", reference: item.reference, error } : item;
      }),
    });
  } finally {
    for (const owner of owners) claims.release(owner);
  }
}

/**
 * Sends each resource once and reports each item's own outcome.
 *
 * The write is per resource and the outcome is per item, because those are two
 * different things: several items can share one request, and each of them
 * succeeded or failed exactly as that request did. A resource nothing changed
 * is not sent at all, and every item resting on it says so.
 */
async function sendItems(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: ItemsContext,
): Promise<AppliedItems> {
  const failures = new Map<string, ToolError>();
  let unresolved: ToolError | undefined;
  let accepted = 0;
  const confirmed = new Map<string, ReadonlySet<number>>();
  /** The resources whose write was accepted, or lost its answer. */
  const requested = new Set<string>();

  for (const write of context.writes) {
    if (!write.changed) {
      continue;
    }
    // Every artist PUT queues a move, even when only monitoring changes.
    // The bulk child monitoring route does not update the artist.
    if (mediaApplicationProfiles[application].recordWriteQueuesMove && !write.confirm) {
      const busy = reserveFileWrite(invocation, application);
      if (busy) {
        failures.set(write.path, busy);
        continue;
      }
    }
    try {
      await writeResource(invocation.adapter.client, write.path, write.payload);
      accepted += 1;
      requested.add(write.path);
    } catch (error) {
      const failure = sentFailure(toolErrorForThrown(error, application), context.intent);
      failures.set(write.path, failure);
      if (!toolErrorProvesNoEffect(failure.code)) {
        requested.add(write.path);
        unresolved ??= failure;
      }
      continue;
    }
    if (write.confirm !== undefined) {
      try {
        const reread = await write.confirm(invocation.adapter.client);
        confirmed.set(write.path, reread);
        // A re-read finding a record unchanged does not prove the answered
        // request left it alone: another client may have put it back before
        // the re-read ran. So any record it names and does not find changed
        // leaves the receipt open, whatever the others show.
        const named = context.items.filter(
          (item) => item.status === "ok" && item.changed && item.resourcePath === write.path,
        );
        if (named.some((item) => item.status === "ok" && !reread.has(item.id))) {
          unresolved ??= unknownOutcome(
            conflict(
              invocation,
              "the application answered the change, but a re-read shows some of it not in effect, so what it did is not known",
            ),
            context.intent,
          );
        }
      } catch (error) {
        // The write was answered, so whatever the re-read failed with, what it
        // did is not known: the receipt stays open to reconciliation.
        const failure = unknownOutcome(toolErrorForThrown(error, application), context.intent);
        failures.set(write.path, failure);
        unresolved ??= failure;
      }
    }
  }

  const outcomes = context.items.map((item) => {
    if (item.status === "error") {
      return itemOutcome(item.reference, item.error, []);
    }
    // An item that already matched asked nothing of the write it shares a
    // resource with, so that write's failure is not its own.
    const failure = item.changed ? failures.get(item.resourcePath) : undefined;
    if (failure !== undefined) {
      return itemOutcome(item.reference, failure, []);
    }
    const reread = confirmed.get(item.resourcePath);
    if (reread !== undefined && item.changed && !reread.has(item.id)) {
      return itemOutcome(
        item.reference,
        unknownOutcome(
          conflict(
            invocation,
            "the application answered the change, but a re-read shows this record unchanged",
          ),
          context.intent,
        ),
        [],
      );
    }
    return itemOutcome(
      item.reference,
      undefined,
      item.changed
        ? []
        : ["this record already matched the requested state; nothing was sent for it"],
    );
  });

  const effects = effectsOfRequested(
    context,
    context.items.filter(
      (item) => item.status === "ok" && item.changed && requested.has(item.resourcePath),
    ),
  );
  return { outcomes, effects, unresolved, accepted };
}

/** The effects of the items a call requested something of, and none where there are none. */
function effectsOfRequested<TItem>(
  context: { readonly effectsOf: (items: readonly TItem[]) => readonly Effect[] },
  items: readonly TItem[],
): readonly Effect[] {
  return items.length === 0 ? [] : context.effectsOf(items);
}

/**
 * Sends one request per selected file or record and reports each item's own
 * outcome.
 *
 * The same division as {@link applyItems}: the request is per resource and the
 * outcome is per item, because two references can name one resource and both of
 * them succeeded or failed exactly as its one request did.
 */
async function applyRequests(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: RequestsContext,
): Promise<AppliedItems> {
  const failures = new Map<string, ToolError>();
  let unresolved: ToolError | undefined;
  let accepted = 0;

  /** The requests that were accepted, or lost their answer. */
  const requested = new Set<string>();
  const uncertain = new Map<string, string>();
  for (const request of context.requests) {
    if (request.importConflict) {
      failures.set(request.path, request.importConflict);
      continue;
    }
    const deletion = request.deletion;
    if (deletion !== undefined && !invocation.titleWrite?.reserveDeletion(deletion)) {
      failures.set(
        request.path,
        conflict(
          invocation,
          "a concurrent add may have changed the files this deletion would remove, so nothing was sent for this record",
        ),
      );
      continue;
    }
    try {
      await request.send(invocation.adapter.client);
      accepted += 1;
    } catch (error) {
      // A file deletion answered 409 is one the instance refused as
      // conflicting with its own state: nothing was deleted, and a retry may
      // succeed once that state has moved on.
      const failure =
        context.intent === "delete_file" && isUpstreamError(error) && error.status === 409
          ? conflict(invocation, "the instance refused to delete this file, and it was not deleted")
          : sentFailure(toolErrorForThrown(error, application), context.intent);
      failures.set(request.path, failure);
      if (toolErrorProvesNoEffect(failure.code)) {
        if (deletion !== undefined) invocation.titleWrite?.cancelDeletion(deletion);
        continue;
      }
      unresolved ??= failure;
      if (request.reuseWarning !== undefined) {
        uncertain.set(
          request.path,
          `File deletion may be running in the background. ${request.reuseWarning}`,
        );
      }
    }
    requested.add(request.path);
    // Active reservations protect the request itself. Keep the target for
    // overlapping imports after the reservation is released, except when
    // the upstream response proved no effect and continued above.
    if (request.recordDeletion) invocation.titleWrite?.noteRecordDeletion(request.recordDeletion);
  }

  const outcomes = context.items.map((item) => {
    if (item.error !== undefined) {
      return itemOutcome(item.reference, item.error, []);
    }
    const failure = item.requestPath === undefined ? undefined : failures.get(item.requestPath);
    const warning = item.requestPath === undefined ? undefined : uncertain.get(item.requestPath);
    return itemOutcome(
      item.reference,
      failure,
      failure === undefined
        ? [...(item.warnings ?? []), ...(item.appliedWarnings ?? [])]
        : warning === undefined
          ? []
          : [warning],
    );
  });

  const effects = effectsOfRequested(
    context,
    context.items.filter(
      (item) => item.requestPath !== undefined && requested.has(item.requestPath),
    ),
  );
  return { outcomes, effects, unresolved, accepted };
}

/**
 * The failure of an apply that changed nothing, so its receipt settles
 * `failed` and the same call can be retried.
 *
 * It changed nothing when the application accepted no write and nothing it was
 * sent is unresolved: every item then failed before its request, was refused in
 * a way that proves no effect, or already matched. One accepted write settles
 * the call as applied, since a retry would send that write again, and a write
 * whose answer was lost leaves the outcome unknown instead.
 */
function noEffectFailure(applied: AppliedItems): ToolError | undefined {
  return applied.unresolved === undefined && applied.accepted === 0
    ? applied.outcomes.find((item) => item.error !== undefined)?.error
    : undefined;
}

/**
 * Runs one allowlisted command, or reports that there was nothing to run.
 *
 * The payload was built by the precondition reader from what it read, so what
 * is sent here is exactly what the plan disclosed. An accepted command becomes a
 * job the caller can follow; one the instance acknowledged with nothing leaves
 * the receipt reconcilable rather than reporting a command nothing confirmed.
 */
async function applyCommand(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: CommandContext,
): Promise<OperationOutcome> {
  if (context.payload === undefined) {
    return { status: "ok", items: [itemOutcome(context.reference, undefined, context.warnings)] };
  }

  invocation.onSend?.(context.effects);
  const accepted: CommandAcceptance | undefined = await startCommand(
    invocation.adapter.client,
    application,
    context.workflow,
    context.payload,
  );
  if (accepted === undefined) {
    return {
      status: "ok",
      effects: context.effects,
      warnings: context.warnings,
      outcomeUnknown: conflict(
        invocation,
        "the command was sent but the instance returned nothing to confirm it",
      ),
    };
  }

  const job = invocation.state.jobs.project({
    application,
    command: { name: accepted.name, upstreamId: String(accepted.upstreamId) },
    observation: { state: accepted.state },
    cancellation: { supported: false },
  });

  return {
    status: "ok",
    effects: context.effects,
    warnings: context.warnings,
    items: [itemOutcome(context.reference, undefined, [])],
    job: job.reference,
  };
}

function planForItems(context: ItemsContext): {
  requestedEffects: readonly Effect[];
  predictedEffects: readonly Effect[];
  warnings: readonly string[];
} {
  const changing = context.items.filter((item) => item.status === "ok" && item.changed).length;
  const failing = context.items.filter((item) => item.status === "error").length;
  const effects = context.effectsOf(context.items);
  return {
    requestedEffects: effects,
    // Nothing is predicted for a selection that is already in the requested
    // state: an apply would send nothing, and predicting the effect anyway
    // would overstate what the plan is going to do.
    predictedEffects: changing === 0 ? [] : effects,
    warnings: [
      ...context.warnings,
      ...(changing === 0 ? ["every selected record already matches the requested state"] : []),
      ...(failing === 0
        ? []
        : [`${failing} selected record(s) cannot be changed; see the per-item outcomes`]),
    ],
  };
}

/**
 * Plan disclosure for the intents that send one request per selected thing.
 *
 * Predicting nothing when no request is prepared is the same rule the record
 * intents keep: an apply would send nothing, and predicting the effect anyway
 * would overstate what the plan is going to do.
 */
function planForRequests(context: RequestsContext): {
  requestedEffects: readonly Effect[];
  predictedEffects: readonly Effect[];
  warnings: readonly string[];
} {
  const failing = context.items.filter((item) => item.error !== undefined).length;
  const effects = context.effectsOf(context.items);
  return {
    requestedEffects: effects,
    predictedEffects: context.requests.length === 0 ? [] : effects,
    warnings: [
      ...context.planWarnings,
      ...context.warnings,
      ...(context.requests.length === 0 ? ["nothing in this selection needs to be sent"] : []),
      ...(failing === 0
        ? []
        : [`${failing} selected item(s) cannot be changed; see the per-item outcomes`]),
    ],
  };
}

function plannedItems(context: RequestsContext): readonly ItemOutcome[] {
  return context.items.map((item) =>
    itemOutcome(item.reference, item.error, item.error === undefined ? (item.warnings ?? []) : []),
  );
}

/**
 * Adds, monitors, and edits library records.
 *
 * Plan mode discloses what an apply would request and predicts only what the
 * state it just read says will actually follow. Apply mode writes over the
 * resources the precondition reader validated, one record at a time, so every
 * item reports its own outcome and a failure part-way through neither hides the
 * items that succeeded nor claims the ones that did not.
 */
export const libraryChangeHandler: OperationHandler = async (invocation) => {
  const application = mediaApplicationOf(invocation);
  if (!application.ok) {
    return { status: "error", error: application.error };
  }

  const context = invocation.validated;
  if (!isLibraryChangeContext(context)) {
    return {
      status: "error",
      error: conflict(invocation, "the current state of this mutation was not validated"),
    };
  }

  if (context.form === "add") {
    const { effects, warnings } = addEffects(application.value, context);
    // Only an add with something to warn of says so, so the adds of an
    // application with nothing to warn of answer as they always have.
    const warned = warnings.length === 0 ? {} : { warnings };
    if (invocation.mode === "plan") {
      return {
        status: "ok",
        plan: { requestedEffects: effects, predictedEffects: effects, ...warned },
      };
    }

    const child = context.child;
    const profile = mediaApplicationProfiles[application.value];
    if (profile.pendingAddOptions) {
      const root = context.request.rootFolderPath;
      const id = context.candidate.metadataId;
      if (!invocation.titleWrite) {
        return { status: "error", error: conflict(invocation, "the add has no title reservation") };
      }
      const overlap = reserveMusicAdd(
        invocation.state.downloadClaims,
        invocation.adapter,
        invocation.titleWrite,
        child === undefined
          ? {
              artistKey: titleLockKey(profile.record.kind, id),
              path: context.candidate.resource.path,
              root,
            }
          : {
              artistKey: child.parentKey,
              artistId: child.parent.status === "existing" ? child.parent.resource.id : undefined,
              albumKey: titleLockKey(child.profile.kind, id),
              createsArtist: child.parent.status === "new",
              path: child.parent.resource.path,
              root,
            },
      );
      if (typeof overlap === "object") {
        return { status: "error", error: removalConflict(invocation, overlap) };
      }
      if (overlap) {
        return {
          status: "error",
          error: overlap === "files" ? albumFileConflict(invocation) : folderConflict(invocation),
        };
      }
    }
    const payload =
      child === undefined
        ? addMediaPayload(application.value, context.candidate, context.request)
        : child.profile.payload(context.candidate, child.parent, context.request);
    invocation.onSend?.(effects);
    let created: Awaited<ReturnType<typeof createMedia>>;
    try {
      created =
        child === undefined
          ? await createMedia(invocation.adapter.client, application.value, payload)
          : await createChildRecord(invocation.adapter.client, child.profile.kind, payload);
    } catch (error) {
      if (isUpstreamError(error) && error.kind === "not-found") {
        // The route of an add names no record, so it is missing. The receipt
        // settles as failed, which the error's code alone would leave unknown.
        invocation.titleWrite?.cancelAdd();
        return {
          status: "ok",
          unattempted: toolErrorForThrown(error, application.value, "server_composed"),
        };
      }
      if (!isUpstreamError(error) || error.status !== 409) {
        throw error;
      }
      // The database refused a write. Nothing after a title's insert can answer
      // so, which proves nothing was added; an album's may follow the insert of
      // its artist and the removal of an exclusion. The add's warnings say how
      // it goes when it is accepted, so neither answer carries them.
      return child === undefined
        ? { status: "error", error: refusedTitle(invocation) }
        : { status: "ok", effects, outcomeUnknown: refusedAlbum(invocation) };
    }
    if (profile.pendingAddOptions && created !== undefined) {
      invocation.titleWrite?.confirmAdd(
        confirmedAddTitleId(profile, created, context.candidate, child?.parent),
        child === undefined
          ? undefined
          : confirmedAddRecordId(created, context.candidate, child.profile.metadataIdField),
      );
    }
    return {
      status: "ok",
      effects,
      ...warned,
      ...(created === undefined
        ? {
            // The instance accepted the request but told this server nothing
            // about what it created, so the receipt stays reconcilable rather
            // than reporting a record it never saw.
            outcomeUnknown: conflict(
              invocation,
              "the add was sent but the instance returned no record to confirm it",
            ),
          }
        : {}),
    };
  }

  if (context.form === "command") {
    if (invocation.mode === "plan") {
      return {
        status: "ok",
        plan: {
          requestedEffects: context.effects,
          // The preview is the read this plan rests on, so what it found is
          // what an apply will do; nothing further has to be conditioned.
          predictedEffects: context.effects,
          warnings: context.warnings,
        },
        items: [itemOutcome(context.reference, undefined, [])],
      };
    }
    return applyCommand(invocation, application.value, context);
  }

  if (context.form === "requests") {
    if (invocation.mode === "plan") {
      return { status: "ok", plan: planForRequests(context), items: plannedItems(context) };
    }

    const sent = await applyRequests(invocation, application.value, context);
    const unattempted = noEffectFailure(sent);
    return {
      status: "ok",
      items: sent.outcomes,
      effects: sent.effects,
      warnings: context.warnings,
      ...(sent.unresolved === undefined ? {} : { outcomeUnknown: sent.unresolved }),
      ...(unattempted === undefined ? {} : { unattempted }),
    };
  }

  if (invocation.mode === "plan") {
    const plan = planForItems(context);
    return {
      status: "ok",
      plan,
      items: context.items.map((item) =>
        item.status === "error"
          ? itemOutcome(item.reference, item.error, [])
          : itemOutcome(item.reference, undefined, item.changed ? [] : ["already in this state"]),
      ),
    };
  }

  const applied = await applyItems(invocation, application.value, context);
  const unattempted = noEffectFailure(applied);

  return {
    status: "ok",
    items: applied.outcomes,
    effects: applied.effects,
    // They say what follows a change, and nothing does where none was requested.
    warnings: applied.effects.length === 0 ? [] : context.warnings,
    ...(applied.unresolved === undefined ? {} : { outcomeUnknown: applied.unresolved }),
    ...(unattempted === undefined ? {} : { unattempted }),
  };
};
