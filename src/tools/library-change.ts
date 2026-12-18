import { z } from "zod";
import { hasPendingAddOptions, withoutAddOptions } from "../adapters/library/add-options.js";
import {
  type AddMediaRequest,
  addMediaPayload,
  type ConfigurationRecord,
  createChildRecord,
  createMedia,
  currentTagIds,
  findTitleByMetadataId,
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
  type UpstreamResource,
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
  readFileResource,
  readLanguageOptions,
  readQualityOptions,
  readRenameProposals,
  recordDeletionQuery,
  recordDeletionState,
  recordPathState,
  recordTitle,
  renameCommandPayload,
  rewriteFileResource,
  startCommand,
  upstreamCommandName,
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
import { parseUpstream, upstreamId, upstreamText } from "../adapters/library/parse.js";
import {
  type ChildAddParent,
  levelOf,
  type MediaApplicationProfile,
  type MediaChildAddProfile,
  mediaApplicationProfiles,
  modelsSeasons,
} from "../adapters/media-application.js";
import type { UpstreamBody, UpstreamClient } from "../http/client.js";
import { isUpstreamError } from "../http/errors.js";
import type { PreconditionRead, ReadSetObservation } from "../state/plans.js";
import { titleLockKey } from "../state/title-locks.js";
import { canonicalJson } from "../state/tokens.js";
import {
  createToolError,
  type ToolError,
  toolErrorForReferenceFailure,
  toolErrorForThrown,
  toolErrorProvesNoEffect,
} from "./errors.js";
import type {
  ClaimReader,
  OperationHandler,
  OperationInvocation,
  OperationOutcome,
  PreconditionReader,
  UnsettledWrite,
} from "./operations.js";
import type { Effect, EffectSeverity, ItemOutcome } from "./results.js";
import { maxBulkItems } from "./schemas/common.js";
import { type LibraryChangeIntent, libraryChangeIntentSchema } from "./schemas/library.js";

/**
 * The `arr_library_change` add, monitoring, and edit handlers.
 *
 * The division of labour with the shared dispatcher is the point of this file.
 * Everything that decides whether a mutation may run happens in the
 * precondition reader: references are turned back into upstream identities,
 * dependencies are checked against the instance, and the current state of every
 * selected record is read. The dispatcher fingerprints that read for a plan and
 * compares it again before a planned apply, so the handler below never has to
 * ask whether it is allowed to send — only what to send.
 *
 * The reader hands the handler exactly the state it validated, so an apply
 * writes over the resource it just checked rather than over one it re-read
 * afterwards.
 */

const contextKind = "library-change";

type ResolvedMediaKind = MediaRecordKind | MediaLookupKind;

/** A library record a reference names, by the application's own library id. */
interface RecordIdentity {
  readonly kind: MediaRecordKind;
  readonly id: number;
  /** Set when the reference names a season, which has no upstream id of its own. */
  readonly seasonNumber?: number | undefined;
}

/**
 * A lookup result a reference names, by its metadata source's identifier: an
 * integer TVDB or TMDB id, or a MusicBrainz id written as text.
 */
interface LookupIdentity {
  readonly kind: MediaLookupKind;
  readonly metadataId: MetadataId;
}

type MediaIdentity = RecordIdentity | LookupIdentity;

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
  /** Whether this item's own change differs from what it was applied to. */
  readonly changed: boolean;
  /** The claim of the title this item is, or is under, where it holds one. */
  readonly claim?: string | undefined;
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
  /** The records a write naming several of them names. */
  readonly ids?: readonly number[] | undefined;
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
  /** The claim of the title this add creates or files under, where it holds one. */
  readonly claim?: string | undefined;
}

/** A record added on its own below its title, and the title as the read found it. */
interface ChildAdd {
  readonly profile: MediaChildAddProfile;
  readonly parent: ChildAddParent;
  /** The title's name, as the plan discloses it. */
  readonly parentTitle: string;
}

interface ItemsContext {
  readonly kind: typeof contextKind;
  readonly form: "items";
  readonly intent: "set_monitoring" | "edit_media";
  readonly items: readonly ItemValidation[];
  readonly writes: readonly ResourceWrite[];
  /** Call-level notes the plan and the apply both repeat, such as a root move. */
  readonly warnings: readonly string[];
  readonly effects: readonly Effect[];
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
  readonly path: string;
  readonly send: (client: UpstreamClient) => Promise<unknown>;
}

/** One selected file or record, once its reference and current state are read. */
interface SelectedItem {
  readonly reference: string;
  /** The claim of the title this item is, or is under, where it holds one. */
  readonly claim?: string | undefined;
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
  readonly warnings: readonly string[];
  readonly effects: readonly Effect[];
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
  /** The claim of the title the command acts on, where it holds one. */
  readonly claim?: string | undefined;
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

function invalid(invocation: OperationInvocation, message: string): ToolError {
  return createToolError({
    code: "invalid_input",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
  });
}

function conflict(invocation: OperationInvocation, message: string): ToolError {
  return createToolError({
    code: "conflict",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
  });
}

function unsupported(invocation: OperationInvocation, message: string): ToolError {
  return createToolError({
    code: "unsupported_capability",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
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
 * variants for Sonarr and Radarr only, so this narrows a type rather than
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
function resolveMediaIdentity(
  invocation: OperationInvocation,
  token: string,
  property: string,
): Resolved<MediaIdentity> {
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
  if (typeof kind !== "string" || !isResolvableKind(kind)) {
    return { ok: false, error: invalid(invocation, `${property} does not name a library record`) };
  }

  const upstreamId = entry.payload.snapshot.upstreamId;
  if (isMediaLookupKind(kind) && lookupProfiles[kind].metadataIdForm === "text") {
    // Text as the metadata source writes it; it is only ever sent back to the
    // lookup as a search term, never interpolated into a route.
    return upstreamId.trim() === ""
      ? { ok: false, error: invalid(invocation, `${property} does not name a single record`) }
      : { ok: true, value: { kind, metadataId: upstreamId } };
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
  return {
    ok: true,
    value: isMediaLookupKind(kind) ? { kind, metadataId: id } : { kind, id },
  };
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
  "artist_lookup",
  "album_lookup",
];

function isResolvableKind(kind: string): kind is ResolvedMediaKind {
  return resolvableKinds.includes(kind);
}

function isRecordIdentity(identity: MediaIdentity): identity is RecordIdentity {
  return (mediaRecordKinds as readonly string[]).includes(identity.kind);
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

function dependencyObservations(
  results: readonly DependencyResult[],
): readonly ReadSetObservation[] {
  return results.map((result) => ({
    key: `${result.request.property}:${result.request.token}`,
    value: { kind: result.request.kind, id: result.record.id, name: result.record.name },
  }));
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

/**
 * Checks the choices only some applications model: a metadata profile, which
 * an application that has one requires on every add, and new-item monitoring.
 * Naming either for an application without it is refused rather than sent,
 * because these writes replace a whole resource and would tell the
 * application something about itself that is not true of it.
 */
function checkTitleOptions(
  invocation: OperationInvocation,
  profile: MediaApplicationProfile,
  options: {
    readonly metadataProfile?: string | undefined;
    readonly monitorNewItems?: string | undefined;
  },
  metadataProfileRequired: boolean,
): ToolError | undefined {
  if (options.metadataProfile !== undefined && !profile.metadataProfiles) {
    return unsupported(invocation, "this application has no metadata profiles");
  }
  if (
    options.metadataProfile === undefined &&
    profile.metadataProfiles &&
    metadataProfileRequired
  ) {
    return invalid(invocation, "metadataProfile is required for this application");
  }
  if (
    options.monitorNewItems !== undefined &&
    !profile.newItemMonitorSelections.some((selection) => selection === options.monitorNewItems)
  ) {
    return unsupported(
      invocation,
      profile.newItemMonitorSelections.length === 0
        ? "this application does not model monitorNewItems"
        : `this application supports the monitorNewItems selections: ${profile.newItemMonitorSelections.join(", ")}`,
    );
  }
  return undefined;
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
 * Reads one title record and refuses it while the actions its add asked for
 * are still pending on it.
 *
 * Only an application that keeps them on the record is asked; for any other
 * the record is simply returned. The answer is what a write that touches the
 * title, or a record under it, may proceed on.
 */
async function readSettledTitle(
  invocation: OperationInvocation,
  application: MediaApplication,
  id: number,
): Promise<Resolved<UpstreamResource>> {
  const profile = mediaApplicationProfiles[application];
  const resource = await readRecordResource(
    invocation.adapter.client,
    application,
    profile.record.kind,
    id,
  );
  return profile.pendingAddOptions && hasPendingAddOptions(resource)
    ? { ok: false, error: pendingAddConflict(invocation, profile) }
    : { ok: true, value: resource };
}

/**
 * The pending-add guard of one call.
 *
 * Every Lidarr write that touches an artist, or a record or file under one,
 * runs it: a title is refused while its own add actions are still pending on
 * it, and anything under a title while that title's are, because applying them
 * after the write reported success would undo or re-arm what it did. An
 * application that keeps no such actions on its records passes everything and
 * reads nothing.
 *
 * A title that is still pending refuses the whole call, in plan mode as in
 * apply, rather than one item of it: a plan made while the artist is
 * unsettled is refused rather than recorded. So does a title whose record
 * names no metadata identifier, because every such write runs under the
 * title's claim and that identifier is the claim's key: a write that cannot be
 * claimed is not sent. A title that cannot be read at all fails only the items
 * resting on it, as any other unreadable selection does.
 *
 * Each title is read once per call. A title found settled is fingerprinted, so
 * a plan made against it is re-checked at apply, and its claim is what the
 * call's decision rests on, so the dispatcher can confirm the call holds it.
 */
interface SettledGuard {
  /** The refusal of one record of a kind, or `undefined` once its title has settled. */
  check(record: UpstreamResource, kind: MediaRecordKind): Promise<ToolError | undefined>;
  /** The same for something under a title that names it by id — a track file. */
  checkTitle(titleId: number | undefined): Promise<ToolError | undefined>;
  /** The refusal of the whole call, once any title checked has refused it. */
  refusal(): ToolError | undefined;
  /** Every title found settled, for the read set. */
  observations(): readonly ReadSetObservation[];
  /** The claim of one title found settled, by its id. */
  claimOf(titleId: number | undefined): string | undefined;
  /** The claim of every title found settled. */
  claims(): readonly string[];
}

function settledGuard(
  invocation: OperationInvocation,
  application: MediaApplication,
): SettledGuard {
  const profile = mediaApplicationProfiles[application];
  const reads = new Map<number, Promise<Resolved<UpstreamResource>>>();
  const settled = new Map<number, string>();
  const lookup = titleLookupKind(profile);
  let refused: ToolError | undefined;

  /** Accepts a title read in full, or refuses the call over it. */
  const accept = (title: UpstreamResource): ToolError | undefined => {
    const metadataId =
      lookup === undefined ? undefined : textOf(title, lookupProfiles[lookup].metadataIdField);
    const refusal = hasPendingAddOptions(title)
      ? pendingAddConflict(invocation, profile)
      : metadataId === undefined
        ? createToolError({
            code: "unexpected_response",
            message: `${application}: a ${profile.record.kind} this write touches names no metadata identifier, so the write cannot be serialized with others to it, and nothing was sent`,
            application,
          })
        : undefined;
    if (refusal !== undefined) {
      refused ??= refusal;
      return refusal;
    }
    settled.set(title.id, titleClaim(profile, metadataId as string));
    return undefined;
  };
  const checkTitle = async (titleId: number | undefined): Promise<ToolError | undefined> => {
    if (!profile.pendingAddOptions) {
      return undefined;
    }
    if (titleId === undefined) {
      return conflict(
        invocation,
        `this record names no ${profile.record.kind}, so whether that ${profile.record.kind} has finished being added cannot be read`,
      );
    }
    let read = reads.get(titleId);
    if (read === undefined) {
      read = readRecordResource(
        invocation.adapter.client,
        application,
        profile.record.kind,
        titleId,
      ).then(
        (title): Resolved<UpstreamResource> => ({ ok: true, value: title }),
        (error: unknown): Resolved<UpstreamResource> => ({
          ok: false,
          error: toolErrorForThrown(error, application),
        }),
      );
      reads.set(titleId, read);
    }
    const answer = await read;
    return answer.ok ? accept(answer.value) : answer.error;
  };

  return {
    async check(record, kind) {
      if (!profile.pendingAddOptions) {
        return undefined;
      }
      return kind === profile.record.kind ? accept(record) : checkTitle(titleIdOf(record, profile));
    },
    checkTitle,
    refusal: () => refused,
    observations: () =>
      [...settled.keys()].map((id) => ({
        key: `settled:${profile.record.kind}:${id}`,
        value: { pendingAdd: false },
      })),
    claimOf: (titleId) => (titleId === undefined ? undefined : settled.get(titleId)),
    claims: () => [...new Set(settled.values())],
  };
}

/** The title lookup of an application: the one whose candidates are its title records. */
function titleLookupKind(profile: MediaApplicationProfile): MediaLookupKind | undefined {
  return profile.lookups.find((lookup) => lookup.record === profile.record.kind)?.kind;
}

/**
 * The title a record below one names: the artist an album is filed under, by
 * the field the application's rows name their title in.
 */
function titleIdOf(
  resource: UpstreamResource,
  profile: MediaApplicationProfile,
): number | undefined {
  const id = resource[profile.record.field];
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** A text value of an upstream resource, where it is one. */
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

type ChildParentRead =
  | {
      readonly ok: true;
      readonly child: ChildAdd;
      readonly observation: ReadSetObservation;
      /** The title's claim, which the add's decision rests on. */
      readonly claim: string;
    }
  | { readonly ok: false; readonly error: ToolError };

/**
 * Decides which title a record added on its own is filed under.
 *
 * The candidate nests its title, and the title's own lookup — by the metadata
 * identifier the candidate names it by — says whether the library already
 * holds it. A title that is new is sent as the candidate nests it; one already
 * in the library is read and must have finished applying its own add, or the
 * actions still pending on it would undo this add's monitoring after it
 * reported success. Either way what was found is fingerprinted, because the
 * plan discloses it: a different title, or one that arrived or became
 * unsettled since, makes the plan stale rather than adding under it.
 */
async function readChildParent(
  invocation: OperationInvocation,
  application: MediaApplication,
  childProfile: MediaChildAddProfile,
  candidate: LookupCandidate,
): Promise<ChildParentRead> {
  const profile = mediaApplicationProfiles[application];
  const nested = nestedRecord(candidate.resource, childProfile.parentResource);
  const parentId =
    nested === undefined ? undefined : textOf(nested, childProfile.parentMetadataIdField);
  const parentLookup = titleLookupKind(profile);
  if (nested === undefined || parentId === undefined || parentLookup === undefined) {
    return {
      ok: false,
      error: conflict(
        invocation,
        `that lookup result names no ${profile.record.kind} it belongs to, so it cannot be added`,
      ),
    };
  }

  const parentCandidate = await readLookupCandidate(
    invocation.adapter.client,
    application,
    parentLookup,
    parentId,
  );
  if (parentCandidate === undefined) {
    return {
      ok: false,
      error: createToolError({
        code: "stale_reference",
        message: `${application}: the ${profile.record.kind} of that lookup result is no longer offered by this instance`,
        application,
      }),
    };
  }

  // The lookup marks a title the library holds only for the spelling it
  // matched, so one it calls new is looked for in the library too: a held
  // artist is never sent as new, which would bypass the guard below.
  const existingId =
    parentCandidate.existingId ??
    (profile.pendingAddOptions
      ? (await findTitleByMetadataId(invocation.adapter.client, application, parentId))?.id
      : undefined);
  let parent: ChildAddParent;
  if (existingId === undefined) {
    parent = { status: "new", resource: nested };
  } else {
    const settled = await readSettledTitle(invocation, application, existingId);
    if (!settled.ok) {
      return settled;
    }
    // The record is sent as read, and Lidarr files the album under whatever
    // artist it names. So it has to name the artist this add is claimed on:
    // one naming none would leave Lidarr to create an artist, and one naming
    // another would act on an artist whose claim this add does not hold.
    const stored = textOf(settled.value, childProfile.parentMetadataIdField);
    if (stored === undefined) {
      return {
        ok: false,
        error: createToolError({
          code: "unexpected_response",
          message: `${application}: the ${profile.record.kind} that lookup result belongs to has a record that names no metadata identifier, so the add cannot be filed under it, and nothing was sent`,
          application,
        }),
      };
    }
    if (canonicalMetadataId(stored) !== canonicalMetadataId(parentId)) {
      return {
        ok: false,
        error: conflict(
          invocation,
          `the ${profile.record.kind} that lookup result belongs to is recorded under a different metadata identifier than the lookup names, so the add was not sent`,
        ),
      };
    }
    parent = { status: "existing", resource: settled.value };
  }

  return {
    ok: true,
    child: { profile: childProfile, parent, parentTitle: parentCandidate.title },
    claim: titleClaim(profile, parentId),
    observation: {
      // Keyed by the id's canonical form, so the same artist spelled
      // differently on a later read leaves an unchanged plan valid.
      key: `${profile.record.kind}:${canonicalMetadataId(parentId)}`,
      value: {
        title: parentCandidate.title,
        existing: existingId ?? null,
        // Only a settled title gets this far, and a plan made against one is
        // what a title whose add is pending again must invalidate.
        pendingAdd: false,
      },
    },
  };
}

/** The refusal of an add of a record below a title that the library already holds. */
function heldChildConflict(application: MediaApplication, title: string): ToolError {
  return createToolError({
    code: "conflict",
    message: `${application}: “${title}” is already in this library, monitored or not; set its monitoring instead of adding it again`,
    application,
    remediation:
      "Read the record from arr_library_query and call arr_library_change with intent set_monitoring on its reference.",
  });
}

/** Whether a value read from a record is this canonical metadata id. */
function sameMetadataId(value: unknown, canonical: string): boolean {
  return (
    (typeof value === "string" || typeof value === "number") &&
    canonicalMetadataId(value) === canonical
  );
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
 * filed under, and whether that title is new or already in the library.
 */
async function readAddPreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "add_media" }>,
): Promise<PreconditionRead> {
  if (intent.application !== application) {
    return blocked(invalid(invocation, "the named application is not the one being called"));
  }
  const profile = mediaApplicationProfiles[application];
  if (!supportsMonitorSelection(application, intent.monitor)) {
    return blocked(
      unsupported(
        invocation,
        `this application supports the monitor selections: ${monitorSelections[application].join(", ")}`,
      ),
    );
  }
  const options = checkTitleOptions(invocation, profile, intent, true);
  if (options !== undefined) {
    return blocked(options);
  }

  const identity = resolveMediaIdentity(invocation, intent.lookup, "lookup");
  if (!identity.ok) {
    return blocked(identity.error);
  }
  const lookupIdentity = identity.value;
  if (!isMediaLookupKind(lookupIdentity.kind) || !("metadataId" in lookupIdentity)) {
    return blocked(invalid(invocation, "lookup must name a metadata lookup result"));
  }
  const kind = lookupIdentity.kind;
  if (lookupApplications[kind] !== application) {
    return blocked(unsupported(invocation, "that lookup result belongs to another application"));
  }

  const childProfile =
    profile.childAdd !== undefined && profile.childAdd.kind === lookupProfiles[kind].record
      ? profile.childAdd
      : undefined;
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
  // already in the library they are not applied, so they are neither read
  // nor depended on, and one deleted since cannot fail the add.
  let dependencies: Resolved<readonly DependencyResult[]> | undefined;
  if (childProfile === undefined) {
    dependencies = await readAddDependencies();
    if (!dependencies.ok) {
      return blocked(dependencies.error);
    }
  }

  const candidate = await readLookupCandidate(
    invocation.adapter.client,
    application,
    kind,
    lookupIdentity.metadataId,
  );
  if (candidate === undefined) {
    return blocked(
      createToolError({
        code: "stale_reference",
        message: `${application}: that lookup result is no longer offered by this instance`,
        application,
      }),
    );
  }

  // A title the lookup calls new may still be held under another spelling of
  // its id, and adding it would create a second one.
  const heldTitle =
    childProfile === undefined && candidate.existingId === undefined && profile.pendingAddOptions
      ? await findTitleByMetadataId(invocation.adapter.client, application, candidate.metadataId)
      : undefined;
  if (candidate.existingId !== undefined || heldTitle !== undefined) {
    return blocked(
      childProfile === undefined
        ? conflict(
            invocation,
            `“${candidate.title}” is already in this library; edit the existing record instead of adding it again`,
          )
        : heldChildConflict(application, candidate.title),
    );
  }

  let child: ChildAdd | undefined;
  const childObservations: ReadSetObservation[] = [];
  // The title this add decides on: the candidate itself, or the one an album
  // is filed under, as the read just found it.
  let claims: readonly string[] = profile.pendingAddOptions
    ? [titleClaim(profile, candidate.metadataId)]
    : [];
  if (childProfile !== undefined) {
    // The lookup marks a record the library holds only for the spelling it
    // matched, and only under the title it now names. So the library is asked
    // for the record itself, by its canonical id and wherever it is filed —
    // under another title, or one the lookup calls new — and one it holds is
    // never added again.
    if (
      profile.pendingAddOptions &&
      (await childProfile.findHeld(
        invocation.adapter.client,
        application,
        candidate.metadataId,
      )) !== undefined
    ) {
      return blocked(heldChildConflict(application, candidate.title));
    }
    const parent = await readChildParent(invocation, application, childProfile, candidate);
    if (!parent.ok) {
      return blocked(parent.error);
    }
    child = parent.child;
    childObservations.push(parent.observation);
    claims = [parent.claim];
    // The lookup marks a record the library holds only for the spelling it
    // matched, so under a held title the title's own records are compared by
    // canonical id too: one held under another spelling is not added again.
    if (child.parent.status === "existing" && profile.pendingAddOptions) {
      const wanted = canonicalMetadataId(candidate.metadataId);
      const held = await childProfile.readHeld(
        invocation.adapter.client,
        application,
        child.parent.resource.id,
      );
      if (held.some((record) => sameMetadataId(record[childProfile.metadataIdField], wanted))) {
        return blocked(heldChildConflict(application, candidate.title));
      }
    }
    if (child.parent.status === "new") {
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
    claim: claims[0],
    candidate,
    request: {
      rootFolderPath,
      qualityProfileId: qualityProfile?.record.id,
      metadataProfileId: metadataProfile?.record.id,
      tagIds: resolved
        .filter((entry) => entry.request.kind === "tag")
        .map((entry) => entry.record.id),
      monitor: intent.monitor,
      // Always sent, so the candidate's own value, which the plan neither
      // discloses nor fingerprints, never decides it.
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
        // overview or rating changes nothing about the effect.
        value: {
          metadataId:
            lookupProfiles[kind].metadataIdForm === "text"
              ? canonicalMetadataId(candidate.metadataId)
              : candidate.metadataId,
          title: candidate.title,
          existing: candidate.existingId ?? null,
        },
      },
      ...childObservations,
      // An album filed under an artist already in the library takes none of
      // the add's root folder, profiles, or tags — the plan says so — so none
      // of them is something applying it depends on.
      ...dependencyObservations(resolved),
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
      const newItems = context.request.monitorNewItems ?? "none";
      effects.push(
        effect(
          application,
          `add its ${profile.record.kind} “${child.parentTitle}” to the library, monitored, with only “${title}” of its ${level}s monitored and new-${level} monitoring ${newItems}`,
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

const editableKinds: readonly MediaRecordKind[] = ["series", "movie", "collection", "artist"];

const monitorableKinds: readonly MediaRecordKind[] = [
  "series",
  "season",
  "episode",
  "movie",
  "collection",
  "artist",
  "album",
];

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
  allowed: readonly MediaRecordKind[],
  identity: MediaIdentity,
): Resolved<RecordIdentity> {
  if (!isRecordIdentity(identity) || !allowed.includes(identity.kind)) {
    return {
      ok: false,
      error: unsupported(
        invocation,
        `this intent accepts ${allowed.join(", ")} records, not a ${identity.kind.replaceAll("_", " ")}`,
      ),
    };
  }
  if (recordApplications[identity.kind] !== application) {
    return {
      ok: false,
      error: unsupported(invocation, `this application has no ${identity.kind} records`),
    };
  }
  return { ok: true, value: identity };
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

/** The monitored flag a record reports, where it reports one. */
function monitoredFlag(resource: UpstreamResource): boolean | undefined {
  return typeof resource.monitored === "boolean" ? resource.monitored : undefined;
}

/** The named edits the target application has no field for. */
function foreignEditFields(
  application: MediaApplication,
  changes: Readonly<Record<string, unknown>>,
): readonly string[] {
  return Object.entries(editFieldApplications)
    .filter(([field, owner]) => changes[field] !== undefined && owner !== application)
    .map(([field]) => field);
}

interface ItemChanges {
  readonly changes: RecordChanges;
  /** Tag identifiers to add and remove, applied against each record's own list. */
  readonly addTags: readonly number[];
  readonly removeTags: readonly number[];
}

function tagChangesFor(resource: UpstreamResource, changes: ItemChanges): readonly number[] {
  const current = currentTagIds(resource);
  const removed = new Set(changes.removeTags);
  const kept = current.filter((tag) => !removed.has(tag));
  return [...new Set([...kept, ...changes.addTags])];
}

interface ReadItemsResult {
  readonly items: readonly ItemValidation[];
  readonly writes: readonly ResourceWrite[];
  readonly guard: SettledGuard;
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
 * Where the application keeps an added title's pending add actions on its
 * record, every selected title, and the title of every selected record under
 * one, is read first, and an item whose title still carries them fails alone:
 * applying them would undo this change after it reported success.
 *
 * A reference that cannot be resolved or read fails that item alone. Blocking
 * the whole call would hide the outcome of every other item, and a bulk change
 * is explicitly not transactional.
 */
async function readItems(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: "set_monitoring" | "edit_media",
  references: readonly string[],
  changes: ItemChanges,
): Promise<ReadItemsResult> {
  const profile = mediaApplicationProfiles[application];
  const items: ItemValidation[] = [];
  // Insertion-ordered, so the writes are sent in the order the caller's items
  // first named their resources.
  const rewritten = new Map<string, { resource: UpstreamResource; changed: boolean }>();
  const originals = new Map<string, UpstreamResource>();
  const guard = settledGuard(invocation, application);
  const bulk =
    intent === "set_monitoring" && changes.changes.monitored !== undefined
      ? profile.childMonitoring
      : undefined;
  const bulkIds: number[] = [];

  for (const reference of references) {
    const identity = resolveMediaIdentity(invocation, reference, "items");
    if (!identity.ok) {
      items.push({ status: "error", reference, error: identity.error });
      continue;
    }

    const checked = checkItemKind(
      invocation,
      application,
      intent === "edit_media" ? editableKinds : monitorableKinds,
      identity.value,
    );
    if (!checked.ok) {
      items.push({ status: "error", reference, error: checked.error });
      continue;
    }
    const { kind, id, seasonNumber } = checked.value;
    const recordPath = recordResourcePath(kind, id);

    let original = originals.get(recordPath);
    if (original === undefined) {
      try {
        original = await readRecordResource(invocation.adapter.client, application, kind, id);
      } catch (error) {
        items.push({ status: "error", reference, error: toolErrorForThrown(error, application) });
        continue;
      }
      originals.set(recordPath, original);
    }

    const refusal = await guard.check(original, kind);
    if (refusal !== undefined) {
      items.push({ status: "error", reference, error: refusal });
      continue;
    }
    const claim = guard.claimOf(kind === profile.record.kind ? id : titleIdOf(original, profile));

    if (bulk !== undefined && bulk.kind === kind) {
      const changed = monitoredFlag(original) !== changes.changes.monitored;
      if (changed && !bulkIds.includes(id)) {
        bulkIds.push(id);
      }
      items.push({
        status: "ok",
        reference,
        kind,
        id,
        // Only an album the request changes rests on it: one already in the
        // requested state is not named in it, and keeps its own outcome
        // whatever the request's is.
        resourcePath: changed ? bulk.route : recordPath,
        resource: original,
        changed,
        claim,
      });
      continue;
    }

    // Tags are resolved against the record as it currently stands upstream, so
    // naming the same record twice cannot add a tag against a list that already
    // includes it.
    const base = rewritten.get(recordPath)?.resource ?? original;
    const rewrite = rewriteResource(base, {
      kind,
      seasonNumber,
      changes: {
        ...changes.changes,
        ...(changes.addTags.length === 0 && changes.removeTags.length === 0
          ? {}
          : { tagIds: tagChangesFor(original, changes) }),
      },
    });
    if (rewrite.status === "blocked") {
      items.push({ status: "error", reference, error: conflict(invocation, rewrite.reason) });
      continue;
    }

    rewritten.set(recordPath, {
      resource: rewrite.resource,
      changed: rewrite.changed || (rewritten.get(recordPath)?.changed ?? false),
    });
    items.push({
      status: "ok",
      reference,
      kind,
      id,
      seasonNumber,
      resourcePath: recordPath,
      resource: original,
      changed: rewrite.changed,
      claim,
    });
  }

  const writes: ResourceWrite[] = [...rewritten].map(([path, write]) => ({
    path,
    // A record write never carries add options back: sent with the options
    // it was read with, it would re-arm the actions clearing them marked done.
    payload: profile.pendingAddOptions ? withoutAddOptions(write.resource) : write.resource,
    changed: write.changed,
  }));
  if (bulk !== undefined && changes.changes.monitored !== undefined) {
    const monitored = changes.changes.monitored;
    const ids = [...bulkIds];
    writes.push({
      path: bulk.route,
      payload: bulk.body(ids, monitored),
      changed: ids.length > 0,
      ids,
      confirm: async (client) => {
        const reread = await bulk.readBack(client, application, ids);
        return new Set(
          reread.filter((record) => monitoredFlag(record) === monitored).map((record) => record.id),
        );
      },
    });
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
  return items.map((item) => ({
    key: `media:${item.reference}`,
    value:
      item.status === "ok"
        ? recordState(application, item.resource, item.seasonNumber)
        : { unreadable: item.error.code },
  }));
}

function describeCount(items: readonly ItemValidation[]): string {
  const count = items.filter((item) => item.status === "ok").length;
  return `${count} record(s)`;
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
): readonly ReadSetObservation[] {
  return items.map((item) => ({ key: `${prefix}:${item.reference}`, value: item.observation }));
}

function describeSelection(items: readonly SelectedItem[], noun: string): string {
  return `${items.filter((item) => item.error === undefined).length} ${noun}(s)`;
}

/**
 * Validates a monitoring or metadata change before anything is written.
 *
 * The dependency reads happen once for the whole call and block it on failure,
 * because a profile that does not exist is not one item's problem; the
 * per-record reads happen per item and fail only that item.
 */
async function readItemPreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<LibraryChangeIntent, { intent: "set_monitoring" | "edit_media" }>,
): Promise<PreconditionRead> {
  if (intent.intent === "edit_media") {
    const foreign = foreignEditFields(application, intent.changes);
    if (foreign.length > 0) {
      return blocked(
        unsupported(invocation, `this application does not model ${foreign.join(" or ")}`),
      );
    }
    const options = checkTitleOptions(
      invocation,
      mediaApplicationProfiles[application],
      intent.changes,
      false,
    );
    if (options !== undefined) {
      return blocked(options);
    }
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

  if (intent.intent === "edit_media") {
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

  const read = await readItems(invocation, application, intent.intent, intent.items, itemChanges);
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
            "the selected records are re-pointed under the new root folder; no file is moved on disk by this change",
          ],
    effects: describeEffects(application, intent, read.items),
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
): readonly Effect[] {
  const scope = describeCount(items);
  const profile = mediaApplicationProfiles[application];
  // Every title record this call sends back queues the application's move job,
  // whatever changed on it, so the plan says so for exactly those it will send.
  const titlesWritten = items.filter(
    (item) => item.status === "ok" && item.changed && item.kind === profile.record.kind,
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
const deletableKinds: readonly MediaRecordKind[] = ["series", "movie", "artist", "album"];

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
  const items: SelectedItem[] = [];
  const requests = new Map<string, PendingRequest>();
  const selectedKinds = new Set<MediaRecordKind>();
  const guard = settledGuard(invocation, application);
  // The titles selected themselves, and the titles of the records selected
  // under one, to refuse a selection naming both.
  const selectedTitles = new Set<number>();
  const childTitles = new Set<number>();

  for (const reference of intent.items) {
    const identity = resolveMediaIdentity(invocation, reference, "items");
    if (!identity.ok) {
      items.push({ reference, error: identity.error, observation: unreadable(identity.error) });
      continue;
    }
    const checked = checkItemKind(invocation, application, deletableKinds, identity.value);
    if (!checked.ok) {
      items.push({ reference, error: checked.error, observation: unreadable(checked.error) });
      continue;
    }

    const resourcePath = recordResourcePath(checked.value.kind, checked.value.id);
    let resource: UpstreamResource;
    try {
      resource = await readRecordResource(
        invocation.adapter.client,
        application,
        checked.value.kind,
        checked.value.id,
      );
    } catch (error) {
      const failure = toolErrorForThrown(error, application);
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }
    // A title whose add is still being applied gains albums and files from
    // its first scan, which a deletion now would race.
    const refusal = await guard.check(resource, checked.value.kind);
    if (refusal !== undefined) {
      items.push({ reference, error: refusal, observation: unreadable(refusal) });
      continue;
    }
    if (checked.value.kind === profile.record.kind) {
      selectedTitles.add(checked.value.id);
    } else if (levelOf(profile, checked.value.kind) !== undefined) {
      const titleId = titleIdOf(resource, profile);
      if (titleId !== undefined) {
        childTitles.add(titleId);
      }
    }

    // Two references naming the same record ask for one deletion, not two: the
    // second request would find nothing and report a failure for a record this
    // call had just removed itself.
    if (!requests.has(resourcePath)) {
      requests.set(resourcePath, {
        path: resourcePath,
        send: (client) =>
          deleteRecordResource(client, resourcePath, recordDeletionQuery(application, choices)),
      });
    }
    items.push({
      reference,
      requestPath: resourcePath,
      claim: guard.claimOf(
        checked.value.kind === profile.record.kind
          ? checked.value.id
          : titleIdOf(resource, profile),
      ),
      observation: recordDeletionState(resource, choices),
      ...(unconfirmedFiles ? { appliedWarnings: [unconfirmedFileDeletion] } : {}),
    });
    selectedKinds.add(checked.value.kind);
  }

  const refusal = guard.refusal();
  if (refusal !== undefined) {
    return blocked(refusal);
  }
  // Deleting a title deletes everything under it, so a selection naming both
  // would depend on which request went first: the title's would remove the
  // record under it, and that record's own deletion — with whatever exclusion
  // it asked for — would then fail. It is refused whole, nothing sent, for the
  // caller to name one or the other.
  if ([...childTitles].some((id) => selectedTitles.has(id))) {
    return blocked(
      invalid(
        invocation,
        `this selection names a ${profile.record.kind} and records under it; deleting the ${profile.record.kind} deletes them too, so name one or the other`,
      ),
    );
  }

  const scope = describeSelection(items, "record");
  const effects: Effect[] = [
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
    warnings,
    effects,
  };

  return {
    status: "ok",
    validated: context,
    observations: [...itemObservationsFor("media", items), ...guard.observations()],
    claims: guard.claims(),
  };
}

/**
 * What a record deletion that asked for its files reports once it succeeded,
 * where the application deletes them only after answering.
 */
const unconfirmedFileDeletion =
  "the record was removed; deletion of its files was requested and is unconfirmed";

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
  readonly guard: SettledGuard;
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
  const guard = settledGuard(invocation, application);
  const profile = mediaApplicationProfiles[application];

  for (const reference of references) {
    const identity = resolveFileIdentity(invocation, application, reference);
    if (!identity.ok) {
      items.push({ reference, error: identity.error, observation: unreadable(identity.error) });
      continue;
    }

    let resource: FileResource;
    try {
      resource = await readFileResource(
        invocation.adapter.client,
        application,
        identity.value.kind,
        identity.value.id,
      );
    } catch (error) {
      const failure = toolErrorForThrown(error, application);
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }

    const parentId = fileParentId(identity.value.kind, resource);
    if (parentId === undefined) {
      const failure = conflict(
        invocation,
        "this file reports no parent record, so it cannot be grouped safely",
      );
      items.push({ reference, error: failure, observation: unreadable(failure) });
      continue;
    }
    // A file's title, while its add is still being applied, is being scanned
    // for the very files this would remove.
    const refusal = await guard.checkTitle(titleIdOf(resource, profile));
    if (refusal !== undefined) {
      items.push({ reference, error: refusal, observation: unreadable(refusal) });
      continue;
    }

    selected.push({ ...identity.value, reference, parentId, resource });
    items.push({
      reference,
      claim: guard.claimOf(titleIdOf(resource, profile)),
      observation: fileState(identity.value.kind, resource, depends),
    });
  }

  return { items, selected, guard };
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
  selected: readonly SelectedFile[],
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
  const read = await readFiles(
    invocation,
    application,
    intent.files,
    intent.intent === "delete_file" ? "identity" : "metadata",
  );
  const refusal = read.guard.refusal();
  if (refusal !== undefined) {
    return blocked(refusal);
  }
  const grouping = checkSingleParent(invocation, read.selected);
  if (grouping !== undefined) {
    return blocked(grouping);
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
          send: (client) => deleteFileResource(client, file.kind, file.id),
        });
      }
      return { ...item, requestPath: path };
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

  const scope = describeSelection(items, "file");
  const context: RequestsContext = {
    kind: contextKind,
    form: "requests",
    intent: intent.intent,
    items,
    requests: [...requests.values()],
    warnings:
      intent.intent === "delete_file"
        ? ["the selected files are deleted from disk by this change"]
        : [],
    effects:
      intent.intent === "delete_file"
        ? [effect(application, `delete ${scope} from disk`, "destructive")]
        : fileChangeEffects(application, intent.changes, scope),
  };

  return {
    status: "ok",
    validated: context,
    observations: [
      ...resolved.observations,
      ...itemObservationsFor("file", items),
      ...read.guard.observations(),
    ],
    claims: read.guard.claims(),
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

/** The records whose files an instance will propose a rename for. */
const renamableKinds: readonly MediaRecordKind[] = ["series", "season", "movie", "artist", "album"];

/** The records that own a folder of their own, and so can be moved. */
const movableKinds: readonly MediaRecordKind[] = ["series", "movie", "artist"];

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
function describeProposals(proposals: readonly RenameProposal[]): readonly string[] {
  return proposals.map((proposal) => {
    const from = proposal.existingPath ?? "a path this instance did not report";
    const to = proposal.newPath ?? "a path this instance did not report";
    return `rename ${from} to ${to}`;
  });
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
  const identity = resolveMediaIdentity(invocation, intent.media, "media");
  if (!identity.ok) {
    return blocked(identity.error);
  }
  const checked = checkItemKind(invocation, application, renamableKinds, identity.value);
  if (!checked.ok) {
    return blocked(checked.error);
  }

  // A season is read through its series. A record below the title — a Lidarr
  // album — is read as itself, and the preview is asked of its title narrowed
  // to it, because that is the one form the rename route takes.
  const profile = mediaApplicationProfiles[application];
  const child = levelOf(profile, checked.value.kind) !== undefined;
  const readKind = checked.value.kind === "season" ? "series" : checked.value.kind;
  const resource = await readRecordResource(
    invocation.adapter.client,
    application,
    readKind,
    checked.value.id,
  );
  const titleId = child ? titleIdOf(resource, profile) : checked.value.id;
  if (titleId === undefined) {
    return blocked(
      conflict(invocation, `this record names no ${profile.record.kind} to rename its files under`),
    );
  }
  // A title whose add is still being applied is still being scanned, and its
  // files with it.
  const guard = settledGuard(invocation, application);
  const refusal = await guard.check(resource, readKind);
  if (refusal !== undefined) {
    return blocked(refusal);
  }
  const proposals = await readRenameProposals(invocation.adapter.client, application, {
    kind: child ? profile.record.kind : readKind,
    id: titleId,
    seasonNumber: checked.value.seasonNumber,
    childId: child ? checked.value.id : undefined,
  });
  if (proposals.length > maxRenameProposals) {
    return blocked(
      invalid(
        invocation,
        `this instance proposes ${proposals.length} renames for that selection and one call may disclose at most ${maxRenameProposals}${
          modelsSeasons(profile) && checked.value.seasonNumber === undefined
            ? "; select a single season instead"
            : ""
        }`,
      ),
    );
  }

  const title = recordTitle(resource) ?? "the selected record";
  const scope = `${proposals.length} file(s)`;
  const context: CommandContext = {
    claim: guard.claims()[0],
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
        : describeProposals(proposals)),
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
      { key: `media:${intent.media}`, value: recordPathState(resource, "record") },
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
      ...guard.observations(),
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
  const identity = resolveMediaIdentity(invocation, intent.media, "media");
  if (!identity.ok) {
    return blocked(identity.error);
  }
  const checked = checkItemKind(invocation, application, movableKinds, identity.value);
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
    checked.value.kind,
    checked.value.id,
  );
  // A title whose add is still being applied is still being scanned in the
  // folder this would move.
  const guard = settledGuard(invocation, application);
  const refusal = await guard.check(resource, checked.value.kind);
  if (refusal !== undefined) {
    return blocked(refusal);
  }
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
    claim: guard.claims()[0],
    kind: contextKind,
    form: "command",
    intent: "move_media",
    reference: intent.media,
    workflow: "move_record",
    ...(settled
      ? {}
      : {
          payload: moveCommandPayload(application, {
            recordId: checked.value.id,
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
      ...guard.observations(),
    ],
    claims: guard.claims(),
  };
}

/* -------------------------------------------------------------------------- */
/* Settling a write whose answer was lost                                      */
/* -------------------------------------------------------------------------- */

/**
 * How a later call establishes what each request this call sent and lost the
 * answer to did, by reading upstream and sending nothing.
 *
 * Every request is settled on its own, by its own effect: an add's record now
 * in the library, a record change now holding the written values, an album
 * now in the requested monitoring state, a deleted record now gone, a started
 * command now listed. Each names the titles it touched and the items resting
 * on it, so a title is held back only while a request touching it is
 * unsettled, and each item reports its own request's outcome.
 */

/** A record read as the instance now holds it, or `undefined` where it is gone. */
async function readIfPresent(
  client: UpstreamClient,
  application: MediaApplication,
  path: string,
): Promise<UpstreamResource | undefined> {
  try {
    return parseUpstream(
      z.looseObject({ id: upstreamId }),
      await client.get(path),
      application,
      path,
    );
  } catch (error) {
    if (isUpstreamError(error) && error.kind === "not-found") {
      return undefined;
    }
    throw error;
  }
}

function addSettlement(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: AddContext,
): UnsettledWrite | undefined {
  if (context.claim === undefined) {
    return undefined;
  }
  const client = invocation.adapter.client;
  const { candidate, child } = context;
  return {
    // One request: nothing else of the call was answered.
    acknowledged: false,
    requests: [
      {
        claims: [context.claim],
        items: [],
        verify: async () => {
          const found =
            child === undefined
              ? await findTitleByMetadataId(client, application, candidate.metadataId)
              : await child.profile.findHeld(client, application, candidate.metadataId);
          return found === undefined
            ? {
                status: "absent",
                evidence: `a later re-read found no “${candidate.title}” in the library`,
              }
            : {
                status: "applied",
                evidence: `a later re-read found “${candidate.title}” in the library`,
              };
        },
      },
    ],
  };
}

function itemsSettlement(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: ItemsContext,
  unresolved: ReadonlySet<string>,
  outcomes: readonly ItemOutcome[],
): UnsettledWrite | undefined {
  const client = invocation.adapter.client;
  const profile = mediaApplicationProfiles[application];
  const state = (resource: UpstreamResource) => canonicalJson(recordState(application, resource));
  const requests = context.writes
    .filter((write) => unresolved.has(write.path))
    .flatMap((write) => {
      const resting = context.items.filter(
        (item): item is Extract<ItemValidation, { status: "ok" }> =>
          item.status === "ok" && item.resourcePath === write.path && item.changed,
      );
      const claims = [
        ...new Set(resting.flatMap((item) => (item.claim === undefined ? [] : [item.claim]))),
      ];
      if (claims.length === 0) {
        return [];
      }
      const monitoring = profile.childMonitoring;
      if (write.ids !== undefined && monitoring !== undefined) {
        // One request named several albums, and each is seen to have changed
        // or not on its own, so each settles on its own.
        const wanted = (write.payload as { monitored?: unknown }).monitored;
        return resting.map((item) => ({
          claims: item.claim === undefined ? [] : [item.claim],
          // A changed record answered directly reports no warning.
          items: [{ reference: item.reference, warnings: [] }],
          verify: async () => {
            const [album] = await monitoring.readBack(client, application, [item.id]);
            return album?.monitored === wanted
              ? {
                  status: "applied" as const,
                  evidence: "a later re-read found an album in the requested state",
                }
              : { status: "absent" as const, evidence: "a later re-read found an album unchanged" };
          },
        }));
      }
      const original = resting[0]?.resource;
      return [
        {
          claims,
          items: resting.map((item) => ({ reference: item.reference, warnings: [] })),
          verify: async () => {
            const now = await readIfPresent(client, application, write.path);
            if (now !== undefined && state(now) === state(write.payload as UpstreamResource)) {
              return {
                status: "applied" as const,
                evidence: "a later re-read found a record holding the written values",
              };
            }
            if (now !== undefined && original !== undefined && state(now) === state(original)) {
              return {
                status: "absent" as const,
                evidence: "a later re-read found a record unchanged",
              };
            }
            return { status: "unknown" as const, evidence: "" };
          },
        },
      ];
    });
  // A record this call changed and was answered for is an effect it had.
  const acknowledged = context.items.some(
    (item, index) =>
      item.status === "ok" &&
      item.changed &&
      !unresolved.has(item.resourcePath) &&
      outcomes[index]?.status === "ok",
  );
  return requests.length === 0 ? undefined : { requests, acknowledged };
}

function requestsSettlement(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: RequestsContext,
  unresolved: ReadonlySet<string>,
  outcomes: readonly ItemOutcome[],
): UnsettledWrite | undefined {
  const client = invocation.adapter.client;
  const requests = context.requests
    .filter((request) => unresolved.has(request.path))
    .flatMap((request) => {
      const resting = context.items.filter((item) => item.requestPath === request.path);
      const claims = [
        ...new Set(resting.flatMap((item) => (item.claim === undefined ? [] : [item.claim]))),
      ];
      return claims.length === 0
        ? []
        : [
            {
              claims,
              // What a directly answered deletion reports for each item,
              // the unconfirmed file deletion among it.
              items: resting.map((item) => ({
                reference: item.reference,
                warnings: [...(item.warnings ?? []), ...(item.appliedWarnings ?? [])],
              })),
              // Each of these requests deletes what its path names, so it has
              // landed exactly when the path no longer answers.
              verify: async () =>
                (await readIfPresent(client, application, request.path)) === undefined
                  ? {
                      status: "applied" as const,
                      evidence: "a later re-read found a deleted record gone",
                    }
                  : {
                      status: "absent" as const,
                      evidence: "a later re-read found a record still there",
                    },
            },
          ];
    });
  // A request this call sent and was answered for is an effect it had.
  const acknowledged = context.items.some(
    (item, index) =>
      item.requestPath !== undefined &&
      !unresolved.has(item.requestPath) &&
      outcomes[index]?.status === "ok",
  );
  return requests.length === 0 ? undefined : { requests, acknowledged };
}

const startedCommandSchema = z.array(
  z.looseObject({
    id: upstreamId,
    status: upstreamText,
    name: upstreamText,
    queued: upstreamText,
    started: upstreamText,
    body: z.record(z.string(), z.unknown()).nullish(),
  }),
);

function commandSettlement(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: CommandContext,
): UnsettledWrite | undefined {
  const payload = context.payload;
  if (context.claim === undefined || payload === undefined) {
    return undefined;
  }
  const client = invocation.adapter.client;
  const name = upstreamCommandName(application, context.workflow);
  // Captured before the command is sent, so a command the instance lists as
  // queued before it is never taken for this one.
  const sentAt = invocation.state.clock.now();
  const sent = Object.entries(payload);
  return {
    // One request: nothing else of the call was answered.
    acknowledged: false,
    requests: [
      {
        claims: [context.claim],
        // A started command answered directly reports no warning for its record.
        items: [{ reference: context.reference, warnings: [] }],
        // A command this dispatch started is listed under the allowlisted name,
        // queued no earlier than it was sent, carrying exactly what was sent:
        // the record, and for a move where from and where to.
        verify: async () => {
          const route = "command";
          const commands = parseUpstream(
            startedCommandSchema,
            await client.get(route),
            application,
            route,
          );
          const ours = commands.find((command) => {
            const at = Date.parse(command.queued ?? command.started ?? "");
            return (
              command.name === name &&
              Number.isFinite(at) &&
              at >= sentAt &&
              sent.every(
                ([key, value]) => canonicalJson(command.body?.[key]) === canonicalJson(value),
              )
            );
          });
          return ours !== undefined
            ? {
                status: "applied",
                evidence: `a later re-read found the ${name} command it started`,
                // The name this server sent, never the one upstream echoed.
                command: { name, upstreamId: String(ours.id), state: ours.status ?? undefined },
              }
            : {
                status: "absent",
                evidence: `a later re-read found no ${name} command it started`,
              };
        },
      },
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
 * The reads one claim discovery makes, each answered at most once.
 *
 * A selection of fifty albums of one artist reads that artist once, not fifty
 * times. Every read here is advisory: it only guesses which claims to take, so
 * a read that fails answers nothing rather than failing the call, and the
 * precondition read that runs under the claims — which never reuses these —
 * reports the titles it actually decided on, which the dispatcher takes before
 * anything is sent.
 */
interface ClaimDiscovery {
  record(kind: MediaRecordKind, id: number): Promise<UpstreamResource | undefined>;
  file(kind: MediaFileKind, id: number): Promise<FileResource | undefined>;
}

function claimDiscovery(
  invocation: OperationInvocation,
  application: MediaApplication,
): ClaimDiscovery {
  const answers = new Map<string, Promise<unknown>>();
  const once = <TRecord>(
    key: string,
    read: () => Promise<TRecord>,
  ): Promise<TRecord | undefined> => {
    let answer = answers.get(key) as Promise<TRecord | undefined> | undefined;
    if (answer === undefined) {
      answer = read().catch(() => undefined);
      answers.set(key, answer);
    }
    return answer;
  };
  const client = invocation.adapter.client;
  return {
    record: (kind, id) =>
      once(`${kind}/${id}`, () => readRecordResource(client, application, kind, id)),
    file: (kind, id) =>
      once(`${kind}/${id}`, () => readFileResource(client, application, kind, id)),
  };
}

/** The claim of the title one record is, or is filed under, as discovery read it. */
async function titleClaimFor(
  discovery: ClaimDiscovery,
  profile: MediaApplicationProfile,
  record: UpstreamResource | FileResource | undefined,
  isTitle: boolean,
): Promise<string | undefined> {
  const lookup = titleLookupKind(profile);
  if (record === undefined || lookup === undefined) {
    return undefined;
  }
  const titleId = isTitle ? undefined : titleIdOf(record, profile);
  const title = isTitle
    ? record
    : titleId === undefined
      ? undefined
      : await discovery.record(profile.record.kind, titleId);
  const metadataId =
    title === undefined ? undefined : textOf(title, lookupProfiles[lookup].metadataIdField);
  return metadataId === undefined ? undefined : titleClaim(profile, metadataId);
}

/**
 * The title a reference's record belongs to, by its claim: the artist an
 * artist reference names, or the one an album reference is filed under. Read
 * from the instance, because a library reference names a library id and the
 * claim is keyed by the identifier the `media` toolset's removal takes it
 * under.
 */
async function titleClaimOf(
  invocation: OperationInvocation,
  application: MediaApplication,
  discovery: ClaimDiscovery,
  reference: string,
): Promise<string | undefined> {
  const profile = mediaApplicationProfiles[application];
  const identity = resolveMediaIdentity(invocation, reference, "items");
  if (!identity.ok || !isRecordIdentity(identity.value)) {
    return undefined;
  }
  const { kind, id } = identity.value;
  const isTitle = kind === profile.record.kind;
  if (
    recordApplications[kind] !== application ||
    (!isTitle && levelOf(profile, kind) === undefined)
  ) {
    return undefined;
  }
  return titleClaimFor(discovery, profile, await discovery.record(kind, id), isTitle);
}

/** The title a file reference's file belongs to, by its claim. */
async function fileClaimOf(
  invocation: OperationInvocation,
  application: MediaApplication,
  discovery: ClaimDiscovery,
  reference: string,
): Promise<string | undefined> {
  const identity = resolveFileIdentity(invocation, application, reference);
  if (!identity.ok) {
    return undefined;
  }
  const file = await discovery.file(identity.value.kind, identity.value.id);
  return titleClaimFor(discovery, mediaApplicationProfiles[application], file, false);
}

/**
 * The one claim key per title, shared with the `media` toolset's removal: the
 * title's record kind and its metadata identifier in its canonical form, so
 * `artist:<MusicBrainz id>` whichever toolset, client, or spelling of the id
 * takes it.
 */
function titleClaim(profile: MediaApplicationProfile, metadataId: MetadataId): string {
  return titleLockKey(profile.record.kind, metadataId);
}

/**
 * The titles an apply writes to, claimed for as long as it runs.
 *
 * Only an application that keeps an added title's pending add actions on its
 * record needs them: its adds decide whether a title exists, and its other
 * writes to a title could race the actions that add left pending. For it,
 * every write it serves takes one claim per title it touches — an add, a
 * monitoring change, an edit, a deletion, a move, a rename, and a track-file
 * deletion — so two overlapping adds of one new artist's albums cannot both
 * find the artist absent and both create it, and nothing runs the pending-add
 * guard against a title another call is writing to.
 *
 * The keys are read here, before they are held, and read again by the
 * precondition read that runs under them, which reports the titles it decided
 * on; the dispatcher takes any it does not already hold and reads again. So a
 * read failing here costs nothing but that second read: it claims nothing,
 * and the failure, if it persists, is reported by the read that decides.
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
  const discovery = claimDiscovery(invocation, application.value);

  switch (intent.value.intent) {
    case "add_media": {
      const identity = resolveMediaIdentity(invocation, intent.value.lookup, "lookup");
      if (!identity.ok || !("metadataId" in identity.value)) {
        return [];
      }
      const { kind, metadataId } = identity.value;
      if (lookupApplications[kind] !== application.value) {
        return [];
      }
      if (lookupProfiles[kind].record === profile.record.kind) {
        return [titleClaim(profile, metadataId)];
      }
      const child = profile.childAdd;
      if (child === undefined || lookupProfiles[kind].record !== child.kind) {
        return [];
      }
      // Advisory, as every discovery read is: a lookup that fails claims
      // nothing here, and the read under the claims decides.
      const candidate = await readLookupCandidate(
        invocation.adapter.client,
        application.value,
        kind,
        metadataId,
      ).catch(() => undefined);
      const nested =
        candidate === undefined
          ? undefined
          : nestedRecord(candidate.resource, child.parentResource);
      const parentId =
        nested === undefined ? undefined : textOf(nested, child.parentMetadataIdField);
      return parentId === undefined ? [] : [titleClaim(profile, parentId)];
    }
    case "set_monitoring":
    case "edit_media":
    case "delete_media": {
      const keys: string[] = [];
      for (const reference of intent.value.items) {
        const key = await titleClaimOf(invocation, application.value, discovery, reference);
        if (key !== undefined) {
          keys.push(key);
        }
      }
      return keys;
    }
    case "move_media":
    case "rename": {
      const key = await titleClaimOf(invocation, application.value, discovery, intent.value.media);
      return key === undefined ? [] : [key];
    }
    case "delete_file": {
      const keys: string[] = [];
      for (const reference of intent.value.files) {
        const key = await fileClaimOf(invocation, application.value, discovery, reference);
        if (key !== undefined) {
          keys.push(key);
        }
      }
      return keys;
    }
    case "update_file_metadata":
      return [];
  }
};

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

interface AppliedItems {
  readonly outcomes: readonly ItemOutcome[];
  /** The requests, by path, whose outcome no answer established. */
  readonly unresolvedPaths?: ReadonlySet<string> | undefined;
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
   * How many upstream writes were actually dispatched.
   *
   * Counted rather than inferred, because it is the one thing that decides
   * whether this mutation may be recorded as never having happened. "Every
   * item reported an error" does not decide it: a single record whose write
   * timed out produces exactly that, and the request was sent.
   */
  readonly dispatched: number;
  /**
   * Whether every write dispatched was one a re-read established had no
   * effect at all: a request naming several records, none of which the
   * application changed. That proves the call changed nothing as surely as
   * sending nothing would, so it may be retried.
   */
  readonly noEffect?: boolean | undefined;
}

/**
 * Sends each resource once and reports each item's own outcome.
 *
 * The write is per resource and the outcome is per item, because those are two
 * different things: several items can share one request, and each of them
 * succeeded or failed exactly as that request did. A resource nothing changed
 * is not sent at all, and every item resting on it says so.
 */
async function applyItems(
  invocation: OperationInvocation,
  application: MediaApplication,
  context: ItemsContext,
): Promise<AppliedItems> {
  const failures = new Map<string, ToolError>();
  let unresolved: ToolError | undefined;
  let dispatched = 0;

  const confirmed = new Map<string, ReadonlySet<number>>();
  const unresolvedPaths = new Set<string>();
  let confirmedNoEffect = 0;

  for (const write of context.writes) {
    if (!write.changed) {
      continue;
    }
    dispatched += 1;
    try {
      await writeResource(invocation.adapter.client, write.path, write.payload);
    } catch (error) {
      const failure = toolErrorForThrown(error, application);
      failures.set(write.path, failure);
      if (!toolErrorProvesNoEffect(failure.code)) {
        unresolved ??= failure;
        unresolvedPaths.add(write.path);
      }
      continue;
    }
    if (write.confirm !== undefined) {
      try {
        const reread = await write.confirm(invocation.adapter.client);
        confirmed.set(write.path, reread);
        // The request names only records it changes, so a re-read finding
        // none of them changed found that it did nothing.
        if (reread.size === 0) {
          confirmedNoEffect += 1;
        }
      } catch (error) {
        // The write was answered, so whatever the re-read failed with, what it
        // did is not known: the receipt stays open to reconciliation.
        const failure = toolErrorForThrown(error, application);
        failures.set(write.path, failure);
        unresolved ??= failure;
        unresolvedPaths.add(write.path);
      }
    }
  }

  const outcomes = context.items.map((item) => {
    if (item.status === "error") {
      return itemOutcome(item.reference, item.error, []);
    }
    const failure = failures.get(item.resourcePath);
    if (failure !== undefined) {
      return itemOutcome(item.reference, failure, []);
    }
    const reread = confirmed.get(item.resourcePath);
    if (reread !== undefined && item.changed && !reread.has(item.id)) {
      return itemOutcome(
        item.reference,
        conflict(
          invocation,
          "the application answered the change, but a re-read shows this record unchanged",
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

  return {
    outcomes,
    unresolved,
    dispatched,
    unresolvedPaths,
    noEffect: dispatched > 0 && confirmedNoEffect === dispatched && unresolved === undefined,
  };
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
  let dispatched = 0;

  const unresolvedPaths = new Set<string>();

  for (const request of context.requests) {
    dispatched += 1;
    try {
      await request.send(invocation.adapter.client);
    } catch (error) {
      const failure = toolErrorForThrown(error, application);
      failures.set(request.path, failure);
      if (!toolErrorProvesNoEffect(failure.code)) {
        unresolved ??= failure;
        unresolvedPaths.add(request.path);
      }
    }
  }

  const outcomes = context.items.map((item) => {
    if (item.error !== undefined) {
      return itemOutcome(item.reference, item.error, []);
    }
    const failure = item.requestPath === undefined ? undefined : failures.get(item.requestPath);
    return itemOutcome(
      item.reference,
      failure,
      failure === undefined ? [...(item.warnings ?? []), ...(item.appliedWarnings ?? [])] : [],
    );
  });

  return { outcomes, unresolved, dispatched, unresolvedPaths };
}

/**
 * Whether this apply can be recorded as never having happened.
 *
 * Both halves are needed: no upstream request was dispatched at all, and every
 * selection failed before one could be. "Every item errored" alone is equally
 * true of a single resource whose write timed out, and recording that as
 * unattempted would turn "we may have written and do not know" into "we
 * definitely did not", which is the one direction a receipt must never round in.
 *
 * The one exception is a call whose every dispatched write a re-read showed
 * to have changed nothing: it is recorded as having had no effect, so a repeat
 * retries it rather than replaying failures, with the first item failure as
 * the reason. A selection already in the requested state changed nothing
 * either, so it does not stand in the way.
 */
function unattemptedFailure(applied: AppliedItems): ToolError | undefined {
  if (applied.noEffect === true) {
    return applied.outcomes.find((item) => item.status === "error")?.error;
  }
  return applied.dispatched === 0 &&
    applied.outcomes.length > 0 &&
    applied.outcomes.every((item) => item.status === "error")
    ? applied.outcomes[0]?.error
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

  const unsettled = commandSettlement(invocation, application, context);
  let accepted: CommandAcceptance | undefined;
  try {
    accepted = await startCommand(
      invocation.adapter.client,
      application,
      context.workflow,
      context.payload,
    );
  } catch (error) {
    const failure = toolErrorForThrown(error, application);
    return {
      status: "error",
      error: failure,
      ...(toolErrorProvesNoEffect(failure.code) || unsettled === undefined ? {} : { unsettled }),
    };
  }
  if (accepted === undefined) {
    return {
      status: "ok",
      effects: context.effects,
      warnings: context.warnings,
      outcomeUnknown: conflict(
        invocation,
        "the command was sent but the instance returned nothing to confirm it",
      ),
      ...(unsettled === undefined ? {} : { unsettled }),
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
  return {
    requestedEffects: context.effects,
    // Nothing is predicted for a selection that is already in the requested
    // state: an apply would send nothing, and predicting the effect anyway
    // would overstate what the plan is going to do.
    predictedEffects: changing === 0 ? [] : context.effects,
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
  return {
    requestedEffects: context.effects,
    predictedEffects: context.requests.length === 0 ? [] : context.effects,
    warnings: [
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
    if (invocation.mode === "plan") {
      return {
        status: "ok",
        plan: { requestedEffects: effects, predictedEffects: effects, warnings },
      };
    }

    const child = context.child;
    const unsettled = addSettlement(invocation, application.value, context);
    let created: UpstreamResource | undefined;
    try {
      created =
        child === undefined
          ? await createMedia(
              invocation.adapter.client,
              application.value,
              addMediaPayload(application.value, context.candidate, context.request),
            )
          : await createChildRecord(
              invocation.adapter.client,
              child.profile.kind,
              child.profile.payload(context.candidate, child.parent, context.request),
            );
    } catch (error) {
      const failure = toolErrorForThrown(error, application.value);
      return {
        status: "error",
        error: failure,
        ...(toolErrorProvesNoEffect(failure.code) || unsettled === undefined ? {} : { unsettled }),
      };
    }
    return {
      status: "ok",
      effects,
      warnings,
      ...(created === undefined
        ? {
            // The instance accepted the request but told this server nothing
            // about what it created, so the receipt stays reconcilable rather
            // than reporting a record it never saw.
            outcomeUnknown: conflict(
              invocation,
              "the add was sent but the instance returned no record to confirm it",
            ),
            ...(unsettled === undefined ? {} : { unsettled }),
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
    const unattempted = unattemptedFailure(sent);
    const unsettled =
      sent.unresolved === undefined
        ? undefined
        : requestsSettlement(
            invocation,
            application.value,
            context,
            sent.unresolvedPaths ?? new Set(),
            sent.outcomes,
          );
    return {
      status: "ok",
      items: sent.outcomes,
      effects: context.effects,
      warnings: context.warnings,
      ...(sent.unresolved === undefined ? {} : { outcomeUnknown: sent.unresolved }),
      ...(unattempted === undefined ? {} : { unattempted }),
      ...(unsettled === undefined ? {} : { unsettled }),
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
  const unattempted = unattemptedFailure(applied);
  const unsettled =
    applied.unresolved === undefined
      ? undefined
      : itemsSettlement(
          invocation,
          application.value,
          context,
          applied.unresolvedPaths ?? new Set(),
          applied.outcomes,
        );

  return {
    status: "ok",
    items: applied.outcomes,
    effects: context.effects,
    warnings: context.warnings,
    ...(applied.unresolved === undefined ? {} : { outcomeUnknown: applied.unresolved }),
    ...(unattempted === undefined ? {} : { unattempted }),
    ...(unsettled === undefined ? {} : { unsettled }),
  };
};
