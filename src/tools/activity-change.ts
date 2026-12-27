import {
  blocklistRecordState,
  blocklistRemovalEffects,
  checkHistoryFailure,
  type DownloadHistory,
  type FailureHandlingPolicy,
  failurePolicyState,
  type HistoryRecordLookup,
  historyFailureEffects,
  historyRecordState,
  type MutationEffects,
  markHistoryFailed,
  type Reconciliation,
  type RecordLookup,
  readBlocklistRecord,
  readDownloadFailures,
  readDownloadHistory,
  readFailureHandlingPolicy,
  readHistoryRecord,
  reconcileBlocklistRemoval,
  reconcileDownloadFailure,
  removeBlocklistRecord,
} from "../adapters/activity/changes.js";
import { profileFor } from "../adapters/activity/media.js";
import type { BlocklistRecord, HistoryRecord } from "../adapters/activity/model.js";
import { verbatimDownloadIdentity } from "../adapters/activity/parse.js";
import type { MediaApplication } from "../adapters/library/model.js";
import { isMediaApplication } from "../adapters/library/model.js";
import type { HistoryFailure, HistoryFailureHold } from "../state/history-failures.js";
import type { PreconditionRead, ReadSetObservation } from "../state/plans.js";
import { resolveBlocklistReference, resolveHistoryReference } from "./activity-references.js";
import {
  createSummaryError,
  createToolError,
  type ToolError,
  toolErrorForRoute,
  toolErrorForThrown,
  toolErrorProvesNoEffect,
} from "./errors.js";
import type { OperationHandler, OperationInvocation, PreconditionReader } from "./operations.js";
import type { Effect, ItemOutcome } from "./results.js";
import { type ActivityChangeIntent, activityChangeIntentSchema } from "./schemas/activity.js";
import { checkFailure, lostHint, withUnknownOutcomeAdvice } from "./unknown-outcome.js";

/**
 * The `arr_activity_change` handlers.
 *
 * The division of labour is the one `arr_library_change` established, and it is
 * what makes these two mutations unreachable without their current-state
 * validation: everything that decides whether a mutation may run happens in the
 * precondition reader — references become upstream identities, each record is
 * re-read from the instance, and a history record that is not a grab is refused
 * — and the dispatcher hands the handler exactly what that reader resolved. The
 * handler below never asks whether it may send, only what to send.
 *
 * Both intents act on one record at a time upstream. A selection of several is
 * therefore several requests, reported per item and explicitly not atomic; no
 * bulk or clear-all route is reachable from here.
 */

const contextKind = "activity-change";

/** One selected record, once its reference and current state have been read. */
interface ValidatedHistoryItem {
  readonly reference: string;
  readonly record: HistoryRecord;
  /** The write that marks it failed, by what tells it from another. */
  readonly failure: HistoryFailure;
  /**
   * The download-client identifier the record carried, for the reads of its
   * download's own history and to fingerprint which download a plan disclosed.
   * It is never published.
   */
  readonly downloadId?: string | undefined;
  /**
   * The one grab of the record's download, where the application fails a whole
   * download: what the plan discloses and fingerprints as the extent of the
   * failure.
   */
  readonly downloadGrab?: DownloadGrab | undefined;
}

/** One grab a download's history names: the record, and the album and artist it is of. */
interface DownloadGrab {
  readonly historyRecordId: number;
  readonly mediaId?: number | undefined;
  readonly albumId?: number | undefined;
}

interface ValidatedBlocklistItem {
  readonly reference: string;
  readonly record: BlocklistRecord;
}

type ItemValidation<TItem> =
  | ({ readonly status: "ok" } & TItem)
  | {
      readonly status: "error";
      readonly reference: string;
      readonly error: ToolError;
      /** Set where the item is refused by a hold rather than by what was read. */
      readonly held?: true;
    };

interface HistoryContext {
  readonly kind: typeof contextKind;
  readonly intent: "mark_history_failed";
  readonly application: MediaApplication;
  readonly items: readonly ItemValidation<ValidatedHistoryItem>[];
  /** The instance's failed-download handling, which decides the follow-on. */
  readonly policy: FailureHandlingPolicy;
  /** What could not be read of the policy. */
  readonly policyWarnings: readonly string[];
  readonly effects: MutationEffects;
}

interface BlocklistContext {
  readonly kind: typeof contextKind;
  readonly intent: "remove_blocklist_record";
  readonly application: MediaApplication;
  readonly items: readonly ItemValidation<ValidatedBlocklistItem>[];
  readonly effects: MutationEffects;
}

type ActivityChangeContext = HistoryContext | BlocklistContext;

function isActivityChangeContext(value: unknown): value is ActivityChangeContext {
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

/**
 * Why a grab is not marked failed now: an earlier request to fail it, or its
 * download, is unfinished or lost its answer, and a second one could start a
 * second replacement search.
 */
function heldError(application: MediaApplication, hold: HistoryFailureHold): ToolError {
  return hold === "lost"
    ? {
        ...createToolError({
          code: "conflict",
          message: `${application}: the answer to an earlier request to mark this grab's download failed was lost, so it may already be failed; nothing was sent for this selection`,
          application,
          remediation: `Nothing was sent for this selection, and the outcome of the earlier request is not known. ${lostHint}`,
        }),
        recoverable: false,
      }
    : createToolError({
        code: "conflict",
        message: `${application}: another call was still marking this grab's download failed when this call ran; nothing was sent for this selection`,
        application,
        remediation: `Nothing was sent for this selection, and the outcome of the other call was not known yet when it ran. Once that other call has finished, ${checkFailure}`,
      });
}

/** The error of the call that did send the lost request. */
function lostFailure(error: ToolError): ToolError {
  return withUnknownOutcomeAdvice(error, "arr_activity_change", "mark_history_failed");
}

function unsupported(invocation: OperationInvocation, message: string): ToolError {
  return createToolError({
    code: "unsupported_capability",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
  });
}

function stale(application: MediaApplication, message: string): ToolError {
  return createToolError({
    code: "stale_reference",
    message: `${application}: ${message}`,
    application,
  });
}

function blocked(error: ToolError): PreconditionRead {
  return { status: "blocked", error };
}

/**
 * Turns one record lookup into either the record or the error that describes
 * why it cannot be acted on.
 *
 * The three lookup answers map to two different codes on purpose. A record the
 * instance no longer holds is a `stale_reference`, whose remedy is to read the
 * view again; a record further back than this server will page for is a
 * `conflict`, because the reference is not stale — the record is simply out of
 * reach, and telling a caller to re-read would send it round a loop that ends
 * the same way.
 */
function recordOrError<TRecord>(
  application: MediaApplication,
  lookup: RecordLookup<TRecord>,
  subject: string,
):
  | { readonly ok: true; readonly record: TRecord }
  | { readonly ok: false; readonly error: ToolError } {
  switch (lookup.status) {
    case "found":
      return { ok: true, record: lookup.record };
    case "absent":
      return {
        ok: false,
        error: stale(application, `that ${subject} is no longer held by this instance`),
      };
    default:
      return {
        ok: false,
        error: {
          ...createToolError({
            code: "conflict",
            message: `${application}: that ${subject} is further back than this server will page for; act on it through the instance directly`,
            application,
            remediation: "Someone has to make this change in the application itself.",
          }),
          recoverable: false,
        },
      };
  }
}

function mediaApplicationOf(
  invocation: OperationInvocation,
):
  | { readonly ok: true; readonly value: MediaApplication }
  | { readonly ok: false; readonly error: ToolError } {
  return isMediaApplication(invocation.application)
    ? { ok: true, value: invocation.application }
    : {
        ok: false,
        error: unsupported(invocation, "this application has no history or blocklist to change"),
      };
}

function parseIntent(
  invocation: OperationInvocation,
):
  | { readonly ok: true; readonly value: ActivityChangeIntent }
  | { readonly ok: false; readonly error: ToolError } {
  const parsed = activityChangeIntentSchema.safeParse(invocation.input);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : {
        ok: false,
        error: invalid(
          invocation,
          "the arguments do not match the arr_activity_change input schema",
        ),
      };
}

/**
 * Reads the instance's failed-download handling, degrading rather than blocking.
 *
 * An instance that will not answer this route has not made the mutation
 * impossible — it has made one of its disclosed effects uncertain, which the
 * effect mapping already has a third answer for. Blocking the call would refuse
 * a mutation the caller is entitled to make because a *disclosure* could not be
 * read, so the failure becomes a warning and the prediction says the search may
 * follow.
 */
async function readPolicy(
  invocation: OperationInvocation,
  application: MediaApplication,
): Promise<{ readonly policy: FailureHandlingPolicy; readonly warnings: readonly string[] }> {
  try {
    return {
      policy: await readFailureHandlingPolicy(invocation.adapter.client, application),
      warnings: [],
    };
  } catch {
    return {
      policy: { application },
      warnings: [
        "this instance did not answer for its failed-download handling, so whether a replacement search follows could not be established",
      ],
    };
  }
}

/**
 * Validates a mark-failed before anything is sent.
 *
 * Each reference is resolved, its record re-read through the media-scoped route
 * the reference retained, and held to being a grab. A reference that fails any
 * of those fails that item alone: a selection of several records is several
 * upstream requests and explicitly not transactional, so blocking the call
 * would hide the outcome of every other item.
 */
async function readHistoryPreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<ActivityChangeIntent, { intent: "mark_history_failed" }>,
): Promise<PreconditionRead> {
  const profile = profileFor(application);
  const selection = distinctReferences(intent.records);
  const items: ItemValidation<ValidatedHistoryItem>[] = [];
  const scope = profile.downloadScope;
  // Where failing a grab fails its whole download, one call fails one: several
  // would each need their own extent, claim, and reconciliation beside the
  // others', so the selection is refused whole.
  if (scope.kind === "download" && selection.references.length > 1) {
    return blocked(
      invalid(
        invocation,
        "this selection names more than one history record; mark one Lidarr history record per call",
      ),
    );
  }

  for (const reference of selection.references) {
    const resolved = resolveHistoryReference(invocation.state.references, reference, application);
    if (!resolved.ok) {
      items.push({ status: "error", reference, error: resolved.error });
      continue;
    }

    const { historyRecordId, downloadIdentity } = resolved.value;
    let failure: HistoryFailure = { application, historyRecordId, downloadIdentity };
    // A hold outranks what a read says, whose refusal would send a caller to mark
    // the grab failed elsewhere while that may already have happened. Another
    // call can take it during any of the reads.
    const refuseHeld = () => {
      const hold = invocation.state.historyFailures.heldBy(failure);
      if (hold !== undefined) {
        items.push({ status: "error", reference, error: heldError(application, hold), held: true });
      }
      return hold !== undefined;
    };
    const refuse = (error: ToolError) => {
      if (!refuseHeld()) {
        items.push({ status: "error", reference, error });
      }
    };

    let lookup: HistoryRecordLookup;
    try {
      lookup = await readHistoryRecord(invocation.adapter.client, profile, {
        historyRecordId,
        mediaId: resolved.value.mediaId,
      });
    } catch (error) {
      refuse(toolErrorForRoute(error, application));
      continue;
    }

    const record = recordOrError(application, lookup, "history record");
    if (!record.ok) {
      refuse(record.error);
      continue;
    }

    failure = {
      ...failure,
      downloadIdentity: record.record.downloadIdentity ?? downloadIdentity,
    };
    if (refuseHeld()) {
      continue;
    }

    const usable = checkHistoryFailure(record.record);
    if (usable.status === "blocked") {
      items.push({ status: "error", reference, error: conflict(invocation, usable.reason) });
      continue;
    }
    const downloadId = lookup.status === "found" ? lookup.downloadId : undefined;
    let downloadGrab: DownloadGrab | undefined;
    if (scope.kind === "download") {
      // Failing it acts on the album and artist it is filed under now, so a
      // grab re-filed since the reference was minted is refused before both
      // reads below could agree on the new one.
      const now = grabOf(record.record);
      if (now.albumId !== resolved.value.albumId || now.mediaId !== resolved.value.mediaId) {
        items.push({
          status: "error",
          reference,
          error: stale(
            application,
            "that history record now names another album or artist than its reference does",
          ),
        });
        continue;
      }
      const extent = await readDownload(
        invocation,
        profile,
        record.record,
        downloadId,
        scope.grabbedEventType,
      );
      if (!extent.ok) {
        refuse(extent.error);
        continue;
      }
      downloadGrab = extent.grab;
    }
    items.push({
      status: "ok",
      reference,
      record: record.record,
      failure,
      downloadId,
      downloadGrab,
    });
  }

  // Described from every record this call will actually write, not from the
  // first of them: an effect naming one release while the mutation acts on four
  // is false about the one thing a plan exists to state.
  const usable = items.flatMap((item) => (item.status === "ok" ? [item.record] : []));

  // The follow-on policy is read only when there is a mutation to apply it to.
  // A call that will send nothing does not depend on it, so reading it would
  // cost a request nothing uses, warn about a search that cannot follow, and —
  // the part with teeth — fingerprint state into the read set of a plan whose
  // mutation does not rest on it, which is a plan that goes stale for reasons
  // that were never about it.
  const { policy, warnings } =
    usable.length === 0
      ? { policy: { application } as FailureHandlingPolicy, warnings: [] as readonly string[] }
      : await readPolicy(invocation, application);

  const context: HistoryContext = {
    kind: contextKind,
    intent: "mark_history_failed",
    application,
    items,
    policy,
    policyWarnings: warnings,
    effects: historyEffects(items, policy, warnings),
  };

  return {
    status: "ok",
    validated: context,
    warnings: selection.warnings,
    observations: [
      ...itemObservations(items, historyRecordState),
      ...items.flatMap((item) =>
        item.status === "ok" && item.downloadGrab !== undefined
          ? [
              {
                key: `grabs:${item.reference}`,
                value: {
                  // The id as Lidarr wrote it, so a change only in its spacing is a change.
                  download:
                    item.downloadId === undefined
                      ? null
                      : verbatimDownloadIdentity(item.downloadId),
                  grabs: [
                    [
                      item.downloadGrab.historyRecordId,
                      item.downloadGrab.albumId ?? null,
                      item.downloadGrab.mediaId ?? null,
                    ],
                  ],
                },
              },
            ]
          : [],
      ),
      ...(usable.length === 0 ? [] : [policyObservation(policy)]),
    ],
  };
}

/**
 * The grab a history record's whole download comes to, where the application
 * fails a whole download.
 *
 * Lidarr fails every album any grab of the record's download names. A record
 * carrying no download identifier is failed for its own album alone. A
 * download read whole is failed here only when its one grab is this record:
 * a download whose grabs name several albums or records is refused, with
 * nothing sent, and failing it is deferred to a later change. A read that
 * cannot show it holds every grab refuses the record too.
 */
async function readDownload(
  invocation: OperationInvocation,
  profile: ReturnType<typeof profileFor>,
  record: HistoryRecord,
  downloadId: string | undefined,
  grabbedEventType: number,
): Promise<
  | { readonly ok: true; readonly grab: DownloadGrab }
  | { readonly ok: false; readonly error: ToolError }
> {
  const own = grabOf(record);
  if (downloadId === undefined) {
    return { ok: true, grab: own };
  }
  const refuse = (message: string) => ({
    ok: false as const,
    error: conflict(invocation, message),
  });
  let grabs: DownloadHistory;
  try {
    grabs = await readDownloadHistory(invocation.adapter.client, profile, downloadId, {
      number: grabbedEventType,
      name: "grabbed",
    });
  } catch (error) {
    return { ok: false, error: toolErrorForRoute(error, invocation.application) };
  }
  if (grabs.status === "incomplete") {
    return refuse(
      "the grabs of this record's download could not be read whole within this server's history scan bound, so what failing it acts on is not established; nothing was sent",
    );
  }
  if (grabs.status === "mismatched") {
    return refuse(
      "the read of this record's download answered a record of another download or event, so what failing it acts on is not established; nothing was sent",
    );
  }
  const read = grabs.records
    .map(grabOf)
    .find((candidate) => candidate.historyRecordId === own.historyRecordId);
  if (read === undefined) {
    return refuse(
      "the read of this record's download did not hold this grab, so what failing it acts on is not established; nothing was sent",
    );
  }
  if (read.albumId !== own.albumId || read.mediaId !== own.mediaId) {
    return refuse(
      "this grab names another album or artist in the read of its download than it did when it was read, so what failing it acts on is not established; nothing was sent",
    );
  }
  if (grabs.records.length > 1) {
    return {
      ok: false,
      error: {
        ...createToolError({
          code: "conflict",
          message: `${invocation.application}: this record's download names ${grabs.records.length} grabs, not this one alone, so failing it acts on more than this grab; nothing was sent`,
          application: invocation.application,
          remediation:
            "Someone has to decide in Lidarr whether to mark the whole download failed, since that covers every grab of it.",
        }),
        recoverable: false,
      },
    };
  }
  return { ok: true, grab: read };
}

function grabOf(record: HistoryRecord): DownloadGrab {
  return {
    historyRecordId: record.context.historyRecordId,
    mediaId: record.context.mediaId,
    albumId: record.album === undefined ? undefined : Number(record.album.id),
  };
}

/** What marking the usable ones of these grabs failed does, and what could not be established. */
function historyEffects(
  items: readonly ItemValidation<ValidatedHistoryItem>[],
  policy: FailureHandlingPolicy,
  policyWarnings: readonly string[],
): MutationEffects {
  const usable = items.flatMap((item) => (item.status === "ok" ? [item.record] : []));
  if (usable.length === 0) {
    return { requested: [], predicted: [], warnings: [] };
  }
  const effects = withDownloadEffects(historyFailureEffects(usable, policy), items, policy);
  return { ...effects, warnings: [...policyWarnings, ...effects.warnings] };
}

/**
 * What failing each record's whole download acts on, added to its own effects:
 * the album and artist of its one grab, and, where a replacement search may
 * follow, that it may search that artist.
 */
function withDownloadEffects(
  effects: MutationEffects,
  items: readonly ItemValidation<ValidatedHistoryItem>[],
  policy: FailureHandlingPolicy,
): MutationEffects {
  const application = policy.application;
  const added = items.flatMap((item): Effect[] => {
    // A grab naming no download fails its own album alone.
    if (item.status !== "ok" || item.downloadGrab === undefined || item.downloadId === undefined) {
      return [];
    }
    const { albumId, mediaId } = item.downloadGrab;
    const artist = mediaId === undefined ? "no artist" : `artist ${mediaId}`;
    const album = albumId === undefined ? "no album" : `album ${albumId}`;
    const extent: Effect = {
      application,
      severity: "consequential",
      summary: `act on the whole download this grab belongs to, which names 1 grab: ${album} of ${artist}`,
    };
    return policy.replacementSearch === false
      ? [extent]
      : [
          extent,
          {
            application,
            severity: "consequential",
            summary: `a replacement search that follows may search each artist this download covers: ${artist}`,
          },
        ];
  });
  return {
    requested: [...effects.requested, ...added],
    predicted: [...effects.predicted, ...added],
    warnings: effects.warnings,
  };
}

async function readBlocklistPreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: Extract<ActivityChangeIntent, { intent: "remove_blocklist_record" }>,
): Promise<PreconditionRead> {
  const profile = profileFor(application);
  const selection = distinctReferences(intent.records);
  const items: ItemValidation<ValidatedBlocklistItem>[] = [];

  for (const reference of selection.references) {
    const resolved = resolveBlocklistReference(invocation.state.references, reference, application);
    if (!resolved.ok) {
      items.push({ status: "error", reference, error: resolved.error });
      continue;
    }

    let lookup: RecordLookup<BlocklistRecord>;
    try {
      lookup = await readBlocklistRecord(
        invocation.adapter.client,
        profile,
        resolved.value.blocklistRecordId,
      );
    } catch (error) {
      items.push({ status: "error", reference, error: toolErrorForRoute(error, application) });
      continue;
    }

    const record = recordOrError(application, lookup, "blocklist record");
    if (!record.ok) {
      items.push({ status: "error", reference, error: record.error });
      continue;
    }
    items.push({ status: "ok", reference, record: record.record });
  }

  const context: BlocklistContext = {
    kind: contextKind,
    intent: "remove_blocklist_record",
    application,
    items,
    effects: blocklistEffects(application, items),
  };

  return {
    status: "ok",
    validated: context,
    warnings: selection.warnings,
    observations: itemObservations(items, blocklistRecordState),
  };
}

/** What removing the usable ones of these blocklist records does. */
function blocklistEffects(
  application: MediaApplication,
  items: readonly ItemValidation<ValidatedBlocklistItem>[],
): MutationEffects {
  const usable = items.flatMap((item) => (item.status === "ok" ? [item.record] : []));
  return usable.length === 0
    ? { requested: [], predicted: [], warnings: [] }
    : blocklistRemovalEffects(application, usable);
}

/**
 * One observation per selected record, including the ones that failed.
 *
 * A failed item is fingerprinted too, for the reason the library mutations
 * already record: a plan reports such an item as unchangeable and leaves it out
 * of its predicted effects, so an item that became readable between planning and
 * applying would otherwise be mutated by a plan that said it would not touch it.
 */
function itemObservations<TRecord>(
  items: readonly ItemValidation<{ reference: string; record: TRecord }>[],
  state: (record: TRecord) => Readonly<Record<string, unknown>>,
): readonly ReadSetObservation[] {
  return items.map((item) => ({
    key: `record:${item.reference}`,
    value: item.status === "ok" ? state(item.record) : { unreadable: item.error.code },
  }));
}

/**
 * The follow-on policy, fingerprinted so a plan does not survive it changing.
 *
 * A plan that predicted no replacement search must not apply unchanged once the
 * instance has been reconfigured to redownload failed grabs, because the effect
 * it disclosed would no longer be the effect it produces.
 */
function policyObservation(policy: FailureHandlingPolicy): ReadSetObservation {
  return { key: "policy:failed-download-handling", value: failurePolicyState(policy) };
}

/**
 * The selection with repeats removed, in the order the caller first named them.
 *
 * A reference names one upstream record, so naming it twice asks for the same
 * mutation twice — and these are not idempotent: a grab failed twice can record
 * a second failure and start a second search, and a blocklist record removed
 * twice answers the second attempt with a `404` that reads as a real failure.
 * The receipt collapses a repeated *call* into one mutation; this is the same
 * protection inside a single call, applied before any state is read so a
 * duplicate costs no upstream request either.
 */
function distinctReferences(references: readonly string[]): {
  readonly references: readonly string[];
  readonly warnings: readonly string[];
} {
  const seen = new Set<string>();
  const distinct = references.filter((reference) => {
    if (seen.has(reference)) {
      return false;
    }
    seen.add(reference);
    return true;
  });
  return {
    references: distinct,
    warnings:
      distinct.length === references.length
        ? []
        : [
            `${references.length - distinct.length} repeated record reference(s) were named once each; a record is not mutated twice by naming it twice`,
          ],
  };
}

export const activityChangePreconditions: PreconditionReader = async (invocation) => {
  const application = mediaApplicationOf(invocation);
  if (!application.ok) {
    return blocked(application.error);
  }
  const intent = parseIntent(invocation);
  if (!intent.ok) {
    return blocked(intent.error);
  }

  return intent.value.intent === "mark_history_failed"
    ? readHistoryPreconditions(invocation, application.value, intent.value)
    : readBlocklistPreconditions(invocation, application.value, intent.value);
};

function itemOutcome(
  reference: string,
  error: ToolError | undefined,
  warnings: readonly string[] = [],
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
  /** The records whose request was held back or refused, so nothing was changed. */
  readonly unchanged: ReadonlySet<string>;
  /** The failure, if any, that leaves this mutation's outcome unknown. */
  readonly unresolved?: ToolError | undefined;
  /**
   * The error the receipt settles from when the call is shown to have had no
   * effect, stating which showing that was.
   *
   * It is built from what this loop counted, never picked out of the per-item
   * outcomes. Reusing an item's error would attach one selection's transport
   * failure to a statement about the whole call — and where that item failed
   * with a timeout, it would say the call was never attempted *because* of a
   * timeout, which is two untrue things at once.
   */
  readonly noEffect?: ToolError | undefined;
  /**
   * Whether this server can show that the call as a whole had no effect.
   *
   * True only when nothing succeeded and every failure is one it can show did
   * nothing — a selection that failed validation before a request went out, or
   * an upstream refusal that proves the instance did not act. One item
   * succeeding is enough to make it false, because settling the receipt as
   * retryable would then licence re-sending the write that did land.
   */
  readonly provenNoEffect: boolean;
}

/**
 * Sends one write per selected record and reports each outcome as its own.
 *
 * A write whose failure does not prove the instance ignored it is reconciled
 * against upstream state before it is reported, because a lost answer is not a
 * failure: the record is re-read, and only what that read establishes is
 * reported. Where it confirms the mutation, the item succeeds with a note
 * saying how that was established; otherwise the call's outcome is left unknown
 * so the receipt stays reconcilable.
 */
async function applyItems(
  invocation: OperationInvocation,
  context: ActivityChangeContext,
): Promise<AppliedItems> {
  const application = context.application;
  const profile = profileFor(application);
  const client = invocation.adapter.client;
  const { downloadWrites: writes, historyFailures } = invocation.state;

  // Narrowed once, here, rather than per item. The context is discriminated by
  // its intent, so branching at the top gives each loop below correctly typed
  // records — where branching inside one shared loop would need a cast at every
  // use, and a cast is exactly how a history record would one day be handed to
  // the blocklist route.
  return context.intent === "mark_history_failed"
    ? applyEach(context.items, application, async (item) => {
        const { context, downloadIdentity } = item.record;
        const { downloadId, failure } = item;
        const write = { application, mediaId: context.mediaId, downloadIdentity };
        // The write does not depend on this read: without it, a lost answer
        // only stays unknown. It is not made where another write to the
        // download already rules that out.
        const prior =
          downloadId !== undefined && writes.isOnly(write)
            ? await readDownloadFailures(client, profile, downloadId).catch(() => undefined)
            : undefined;
        return {
          // Asked and claimed in one step, right before the request, so no
          // other call can send it in between.
          claim: () => {
            const hold = historyFailures.heldBy(failure);
            if (hold !== undefined) {
              return heldError(application, hold);
            }
            historyFailures.claim(failure);
            return undefined;
          },
          settle: (lost) => historyFailures.settle(failure, lost),
          lost: lostFailure,
          confirmed:
            "the answer to this write was lost, and a later read of the history shows a new failure of this download, though not which request caused it",
          send: async () => {
            writes.record(write);
            try {
              await markHistoryFailed(client, context.historyRecordId);
            } catch (error) {
              if (toolErrorProvesNoEffect(toolErrorForThrown(error, application).code)) {
                writes.takeBack(write);
              }
              throw error;
            }
          },
          reconcile: async () => {
            if (downloadId === undefined || prior === undefined) {
              return { status: "unconfirmed" };
            }
            const settled = await reconcileDownloadFailure(client, profile, downloadId, prior);
            // Asked after the read, so a write that started meanwhile counts.
            return writes.isOnly(write) ? settled : { status: "unconfirmed" };
          },
        };
      })
    : applyEach(context.items, application, async (item) => {
        const { blocklistRecordId } = item.record.context;
        return {
          lost: (error) =>
            withUnknownOutcomeAdvice(error, "arr_activity_change", "remove_blocklist_record"),
          confirmed:
            "the answer to this write was lost, and the blocklist read afterwards does not list the record",
          send: () => removeBlocklistRecord(client, blocklistRecordId),
          reconcile: () => reconcileBlocklistRemoval(client, profile, blocklistRecordId),
        };
      });
}

/** One write, prepared right before it is sent, and how its lost answer is settled. */
interface PreparedWrite {
  /** Claims the write right before it is sent, or answers why it may not be. */
  readonly claim?: () => ToolError | undefined;
  /** Ends the claim, by whether the write's outcome stayed unknown. */
  readonly settle?: (lost: boolean) => void;
  /** The failure of this write once its outcome is known to be unknown. */
  readonly lost: (failure: ToolError) => ToolError;
  /** What the read that settles a lost answer shows, which is not who did it. */
  readonly confirmed: string;
  readonly send: () => Promise<void>;
  readonly reconcile: () => Promise<Reconciliation>;
}

/**
 * Sends one write per usable record and settles each outcome on its own.
 *
 * The write and the reconciliation are supplied by the caller because they are
 * the only two things that differ between the intents; everything else — the
 * dispatch count, which failures reconcile, and how each answer becomes an item
 * outcome — is the same and is written once.
 */
async function applyEach<TItem extends { readonly reference: string }>(
  items: readonly ItemValidation<TItem>[],
  application: MediaApplication,
  prepare: (item: TItem) => Promise<PreparedWrite>,
): Promise<AppliedItems> {
  const outcomes: ItemOutcome[] = [];
  let unresolved: ToolError | undefined;
  let succeeded = 0;
  let dispatched = 0;
  // Counted rather than inferred from the outcomes: a failure this server
  // cannot show had no effect is what keeps the whole call from being reported
  // as one that never happened.
  let unproven = 0;
  const holds: ToolError[] = [];
  const unchanged = new Set<string>();

  for (const item of items) {
    if (item.status === "error") {
      // Nothing was dispatched for a selection that failed validation, so its
      // failure is one this server can show had no effect.
      outcomes.push(itemOutcome(item.reference, item.error));
      if (item.held) {
        holds.push(item.error);
      }
      continue;
    }

    const write = await prepare(item);
    const held = write.claim?.();
    if (held !== undefined) {
      outcomes.push(itemOutcome(item.reference, held));
      holds.push(held);
      unchanged.add(item.reference);
      continue;
    }
    dispatched += 1;
    let lost = false;
    try {
      await write.send();
      succeeded += 1;
      outcomes.push(itemOutcome(item.reference, undefined));
    } catch (error) {
      const failure = toolErrorForThrown(error, application);
      if (toolErrorProvesNoEffect(failure.code)) {
        outcomes.push(itemOutcome(item.reference, failure));
        unchanged.add(item.reference);
        continue;
      }

      // The answer was lost rather than refused, so what happened is a question
      // for the instance rather than for this process. A reconciliation that
      // itself fails answers nothing, which is `unconfirmed` — never a licence
      // to report the mutation as not having happened.
      const settled = await write.reconcile().catch(() => ({ status: "unconfirmed" }) as const);
      if (settled.status === "confirmed") {
        succeeded += 1;
        outcomes.push(itemOutcome(item.reference, undefined, [write.confirmed]));
        continue;
      }
      lost = true;
      const unknown = write.lost(failure);
      outcomes.push(itemOutcome(item.reference, unknown));
      unproven += 1;
      unresolved ??= unknown;
    } finally {
      write.settle?.(lost);
    }
  }

  const provenNoEffect = outcomes.length > 0 && succeeded === 0 && unproven === 0;
  // One reason that holds back every record is the answer; anything else is
  // summed up, so that no failure hides what helps for another.
  const [first] = holds;
  const hold =
    holds.length === outcomes.length &&
    holds.every((error) => error.remediation === first?.remediation)
      ? first
      : undefined;
  return {
    outcomes,
    unchanged,
    unresolved,
    provenNoEffect,
    ...(provenNoEffect
      ? { noEffect: hold ?? describeNoEffect(application, dispatched, holds.length, outcomes) }
      : {}),
  };
}

/**
 * States which showing established that the call had no effect.
 *
 * The two are different facts and a caller acts on them differently: nothing
 * was sent, or the instance refused every write that was. Both are safe to
 * retry, which is why they settle the same way — but saying which one happened
 * is the difference between a receipt a caller can reason about and one that
 * merely asserts. Whether a retry can help is for the items' own errors to say.
 */
function describeNoEffect(
  application: MediaApplication,
  dispatched: number,
  held: number,
  outcomes: readonly ItemOutcome[],
): ToolError {
  const total = outcomes.length;
  const detail =
    dispatched > 0
      ? `nothing was applied: ${dispatched} write(s) were sent, and the instance refused every one`
      : held > 0
        ? `nothing was sent: earlier requests hold back ${held} of ${total} selected record(s)${held < total ? ", and the rest failed validation" : ""}`
        : `no upstream request was sent: all ${total} selected record(s) failed validation before one could be`;
  return createSummaryError(
    {
      code: "conflict",
      message: `${application}: ${detail}; the per-item outcomes say why each record failed`,
      application,
    },
    outcomes.map((outcome) => outcome.error),
  );
}

function planFor(context: ActivityChangeContext): {
  requestedEffects: readonly Effect[];
  predictedEffects: readonly Effect[];
  warnings: readonly string[];
} {
  const usable = context.items.filter((item) => item.status === "ok").length;
  const failing = context.items.length - usable;
  return {
    requestedEffects: context.effects.requested,
    // Nothing is predicted for a selection nothing can act on: an apply would
    // send no request at all, and predicting the effect anyway would overstate
    // what the plan is going to do.
    predictedEffects: usable === 0 ? [] : context.effects.predicted,
    warnings: [
      ...context.effects.warnings,
      ...(usable === 0 ? ["no selected record can be changed; see the per-item outcomes"] : []),
      ...(failing === 0 || usable === 0
        ? []
        : [`${failing} selected record(s) cannot be changed; see the per-item outcomes`]),
    ],
  };
}

/**
 * Marks history records failed and removes blocklist records.
 *
 * Plan mode discloses what an apply would request and predicts only what the
 * state it just read says will follow. Apply mode sends one request per record,
 * so every item reports its own outcome and a failure part-way through neither
 * hides the records that succeeded nor claims the ones that did not.
 */
export const activityChangeHandler: OperationHandler = async (invocation) => {
  const context = invocation.validated;
  if (!isActivityChangeContext(context)) {
    return {
      status: "error",
      error: conflict(invocation, "the current state of this mutation was not validated"),
    };
  }

  if (invocation.mode === "plan") {
    return {
      status: "ok",
      plan: planFor(context),
      items: context.items.map((item) =>
        item.status === "error"
          ? itemOutcome(item.reference, item.error)
          : itemOutcome(item.reference, undefined),
      ),
    };
  }

  const applied = await applyItems(invocation, context);
  // A mutation may be recorded as having had no effect only where this server
  // can show that of every selection: nothing succeeded, and each failure is
  // one it observed rather than inferred — a selection refused before a request
  // went out, or an upstream refusal that proves the instance did not act.
  // "Every item errored" alone never qualifies, because that is equally true of
  // a single write that timed out, and recording that would turn "we may have
  // written and do not know" into "we definitely did not".
  const unattempted = applied.noEffect;
  // Nothing follows from a request that was held back or refused.
  const requested = (item: { readonly reference: string }) =>
    !applied.unchanged.has(item.reference);
  const effects =
    context.intent === "mark_history_failed"
      ? historyEffects(context.items.filter(requested), context.policy, context.policyWarnings)
      : blocklistEffects(context.application, context.items.filter(requested));

  return {
    status: "ok",
    items: applied.outcomes,
    effects: effects.requested,
    warnings: effects.warnings,
    ...(applied.unresolved === undefined ? {} : { outcomeUnknown: applied.unresolved }),
    ...(unattempted === undefined ? {} : { unattempted }),
  };
};
