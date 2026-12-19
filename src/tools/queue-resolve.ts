import {
  type MediaProfile,
  profileFor,
  type QueueSnapshot,
  readMediaHistory,
  readQueueDetails,
  readQueueSnapshot,
} from "../adapters/activity/media.js";
import type {
  HistoryEventType,
  QueueItem,
  QueueStatus,
  TrackedDownloadState,
} from "../adapters/activity/model.js";
import {
  compileQueueTransition,
  type ObservedQueueItem,
  type QueueResolveIntent,
  type QueueTransition,
  queueIntentItemKind,
  type ReplacementSearch,
} from "../adapters/activity/transitions.js";
import { isMediaApplication, type MediaApplication } from "../adapters/library/model.js";
import type { ApplicationId } from "../applications.js";
import type { UpstreamClient } from "../http/client.js";
import type {
  ApplyReconciliation,
  ApplyRecord,
  ApplySettlement,
  BeginApplyInput,
} from "../state/apply-records.js";
import type { PreconditionRead, ReadSetObservation } from "../state/plans.js";
import { queueDownloadCheck, resolveQueueReference } from "./activity-references.js";
import {
  createToolError,
  type ToolError,
  toolErrorForThrown,
  toolErrorForUpstreamFailure,
  toolErrorProvesNoEffect,
} from "./errors.js";
import type { OperationHandler, OperationInvocation, PreconditionReader } from "./operations.js";
import type { Effect, ItemOutcome } from "./results.js";
import { type QueueResolveIntentInput, queueResolveIntentSchema } from "./schemas/activity.js";

/**
 * The `arr_queue_resolve` plan, apply, and reconciliation behavior.
 *
 * The division of labour matches `arr_library_change`, and for the same reason.
 * Everything that decides whether a mutation may run happens in the precondition
 * reader: references become upstream identities, the row's *current* state is
 * read back from the instance, and the transition is compiled from what was just
 * read. The dispatcher fingerprints that read for a plan and compares it again
 * before a planned apply, so the handler never asks whether it may send — only
 * what to send, against the state the reader validated.
 *
 * Two things are particular to the queue.
 *
 * **The transition is compiled from the fresh read, never from the reference.**
 * A queue reference retains the status it was minted with, which is what lets a
 * wrong-kind intent be refused without any upstream request. It is not evidence
 * of what the row is *now*, and a mutation compiled from a stale snapshot would
 * be compiled against a download that has since finished, failed, or gone.
 *
 * **Nothing here is transactional.** Every selected row is compiled, sent, and
 * reported on its own, because the upstream bulk actions are not transactional
 * and skip stale identifiers silently. One row's refusal decides nothing about
 * the others.
 */

const contextKind = "queue-resolve";

/** One selected row, once its reference and current upstream state have been read. */
interface ValidatedItem {
  readonly reference: string;
  readonly transition: QueueTransition;
  /** The row as the reader just observed it, which is what was compiled from. */
  readonly observed: ObservedQueueItem;
  /**
   * The row's salted download digest, kept for reconciliation alone.
   *
   * It is deliberately not part of {@link ObservedQueueItem}: compilation must
   * not see a download identifier in any form, and this one exists only so a
   * lost outcome can be tied to the download it was about.
   */
  readonly downloadIdentity?: string | undefined;
  /**
   * Every row of the download this row belongs to, where the application acts
   * on a whole download and the transition sends something: what the plan
   * discloses and fingerprints as the delete's extent.
   */
  readonly download?: readonly QueueItem[] | undefined;
  /**
   * The reference of an earlier selected row of the same download, where the
   * application acts on whole downloads. That row's request resolves this one
   * too, so nothing is sent for this row and it reports that row's outcome.
   */
  readonly sameDownloadAs?: string | undefined;
}

type ItemValidation =
  | ({ readonly status: "ok" } & ValidatedItem)
  | { readonly status: "error"; readonly reference: string; readonly error: ToolError };

interface QueueResolveContext {
  readonly kind: typeof contextKind;
  readonly intent: QueueResolveIntent;
  readonly application: MediaApplication;
  readonly items: readonly ItemValidation[];
  readonly effects: readonly Effect[];
  readonly warnings: readonly string[];
  readonly replacementSearch?: ReplacementSearch | undefined;
}

function isQueueResolveContext(value: unknown): value is QueueResolveContext {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === contextKind
  );
}

/**
 * One refusal, named for the application it is actually about.
 *
 * The parameter is the unnarrowed identifier rather than a media application on
 * purpose: the one refusal that fires for a non-media application has to name
 * that application, and a signature that could not express it is what led to a
 * constant standing in for it.
 */
function toolError(
  code: "invalid_input" | "unsupported_capability" | "conflict" | "stale_reference",
  application: ApplicationId,
  message: string,
): ToolError {
  return createToolError({ code, message: `${application}: ${message}`, application });
}

function blocked(error: ToolError): PreconditionRead {
  return { status: "blocked", error };
}

/* -------------------------------------------------------------------------- */
/* Preconditions                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The row as the reader just read it, reduced to what a transition depends on.
 *
 * This is both what the compiler is fed and what the plan's read set observes,
 * and the two being the same set is deliberate: a plan goes stale exactly when
 * something the transition was compiled from moved, and never because an
 * unrelated field did.
 */
function observedFrom(item: QueueItem): ObservedQueueItem {
  return {
    application: item.application,
    queueItemId: item.context.queueItemId,
    itemKind: item.kind,
    status: item.evidence.status,
    trackedState: item.evidence.trackedState,
    mediaId: item.context.mediaId,
  };
}

/**
 * What one selected row contributes to the plan's read set.
 *
 * Deliberately narrow. The row's title, its progress, its remaining bytes, and
 * its estimated completion all move for reasons no transition depends on, and
 * observing them would expire valid plans on a schedule — which teaches a caller
 * to re-plan reflexively instead of reading why a plan went stale. What is here
 * is what compilation branched on, plus the identity it branched about.
 *
 * A row that could not be read is observed too, as the reason it could not. A
 * plan reports such a row as unresolvable and leaves it out of its predicted
 * effects, so a row that became readable in the meantime has to make the plan
 * stale rather than silently widening what applying it would touch.
 */
function itemObservations(items: readonly ItemValidation[]): readonly ReadSetObservation[] {
  return items.map((item) => ({
    key: `queue:${item.reference}`,
    value:
      item.status === "ok"
        ? {
            queueItemId: item.observed.queueItemId,
            itemKind: item.observed.itemKind,
            status: item.observed.status,
            trackedState: item.observed.trackedState ?? null,
            mediaId: item.observed.mediaId ?? null,
          }
        : { unreadable: item.error.code },
  }));
}

/**
 * What each download a selected row belongs to covers, for the read set.
 *
 * The download's salted digest, and its rows by queue id, album, and artist,
 * sorted, so an apply whose fresh read finds any row added to or gone from the
 * download — or moved to another album or artist — is refused as a stale plan,
 * and so is one whose row now belongs to another download, though every row it
 * reads names what the plan's did. The digest is only ever compared, inside
 * the fingerprint the read set is kept as.
 */
function downloadObservations(items: readonly ItemValidation[]): readonly ReadSetObservation[] {
  return items.flatMap((item) =>
    item.status === "ok" && item.download !== undefined
      ? [
          {
            key: `download:${item.reference}`,
            value: {
              download: item.download[0]?.origin?.downloadIdentity ?? null,
              rows: downloadExtent(item.download),
            },
          },
        ]
      : [],
  );
}

function downloadExtent(rows: readonly QueueItem[]) {
  return rows
    .map((row) => ({
      queueItemId: row.context.queueItemId,
      album: row.album?.id ?? null,
      media: row.media?.id ?? null,
    }))
    .sort((left, right) => left.queueItemId - right.queueItemId);
}

/** Distinct values in first-seen order. */
function distinct(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

/**
 * What resolving one row of a whole download acts on, named by library record.
 *
 * Every album the download covers is listed with the artist it is filed
 * under, because the delete removes every one of them from the queue, not
 * only the row that was selected. Where the intent lets a replacement search
 * follow, that search may cover each artist the download names. Records are
 * named by the identifiers a caller's references carry, never by upstream text.
 */
function downloadEffects(
  application: MediaApplication,
  intent: QueueResolveIntent,
  replacementSearch: ReplacementSearch | undefined,
  rows: readonly QueueItem[],
): readonly Effect[] {
  const recordKind = profileFor(application).record.kind;
  const albums = distinct(
    rows.map((row) =>
      row.album === undefined
        ? `a row naming no album${row.media === undefined ? "" : ` of ${recordKind} ${row.media.id}`}`
        : `album ${row.album.id}${row.media === undefined ? "" : ` of ${recordKind} ${row.media.id}`}`,
    ),
  );
  const artists = distinct(
    rows.flatMap((row) => (row.media === undefined ? [] : [`${recordKind} ${row.media.id}`])),
  );
  const effects: Effect[] = [
    {
      application,
      severity: "consequential",
      summary: `act on the whole download this queue item belongs to, which covers ${String(rows.length)} queue row(s): ${albums.join(", ")}`,
    },
  ];
  if (intent === "blocklist_and_remove" && replacementSearch !== "suppress") {
    effects.push({
      application,
      severity: "consequential",
      summary: `the replacement search may search each ${recordKind} this download covers: ${artists.length === 0 ? `no ${recordKind} is named` : artists.join(", ")}`,
    });
  }
  return effects;
}

/**
 * Reads and compiles every selected row from one read of the whole queue, where
 * the application acts on whole downloads.
 *
 * The rows, their state, and their downloads all come from that one read, so
 * what is compiled, disclosed, fingerprinted, and later reconciled against is
 * one queue rather than several reads moments apart that may disagree. A read
 * that cannot show it holds the whole queue refuses the plan, as a conflict
 * that proves no effect. In a complete read, a selected row that is gone, or
 * that now names another record or download than its reference does, is a
 * stale reference; one that names no download is a conflict, since what resolving it
 * acts on is not established. And a download is resolved only when every
 * selected row of it is valid — the download a row belongs to now, or the one
 * its reference was shown under: where one is not, the read cannot be trusted
 * for that download, and its other selected rows are refused with it.
 */
async function readFromQueue(
  invocation: OperationInvocation,
  application: MediaApplication,
  profile: MediaProfile,
  version: string,
  intent: QueueResolveIntentInput,
): Promise<{ items: readonly ItemValidation[] } | { blocked: ToolError }> {
  // A row selected twice is acted on once, as a selection of it alone would be.
  const selected = [...new Set(intent.items)].map((reference) => ({
    reference,
    resolved: resolveQueueReference(invocation.state.references, reference, application, {
      requireKind: queueIntentItemKind(intent.intent),
      property: "items",
    }),
  }));

  let snapshot: QueueSnapshot = { status: "complete", rows: [] };
  if (selected.some((entry) => entry.resolved.ok)) {
    try {
      snapshot = await readQueueSnapshot(invocation.adapter.client, profile);
    } catch (error) {
      return { blocked: toolErrorForThrown(error, application) };
    }
  }
  if (snapshot.status !== "complete") {
    return {
      blocked: toolError(
        "conflict",
        application,
        "the download's full extent could not be read: the queue did not answer whole within this server's queue scan bound, so what resolving it acts on is not established; nothing was sent",
      ),
    };
  }

  const byId = new Map(snapshot.rows.map((row) => [row.context.queueItemId, row]));
  const byDownload = new Map<string, QueueItem[]>();
  for (const row of snapshot.rows) {
    const identity = row.origin?.downloadIdentity;
    if (identity !== undefined) {
      const rows = byDownload.get(identity);
      if (rows === undefined) {
        byDownload.set(identity, [row]);
      } else {
        rows.push(row);
      }
    }
  }

  const read = selected.map(
    ({ reference, resolved }): { item: ItemValidation; identity?: string | undefined } => {
      if (!resolved.ok) {
        return { item: { status: "error", reference, error: resolved.error } };
      }
      const row = byId.get(resolved.value.queueItemId);
      if (
        row === undefined ||
        row.context.mediaId !== resolved.value.mediaId ||
        // A row that now names no download is the conflict below, not this.
        (row.origin?.downloadIdentity !== undefined &&
          queueDownloadCheck(row.origin.downloadIdentity) !== resolved.value.downloadCheck)
      ) {
        return {
          item: {
            status: "error",
            reference,
            error: toolError(
              "stale_reference",
              application,
              row === undefined
                ? "that queue item is no longer in this instance's queue"
                : "that queue item now names another record or download than its reference does",
            ),
          },
          identity: row?.origin?.downloadIdentity,
        };
      }
      const identity = row.origin?.downloadIdentity;
      if (identity === undefined) {
        return {
          item: {
            status: "error",
            reference,
            error: toolError(
              "conflict",
              application,
              "the download this queue item belongs to could not be identified, so what resolving it acts on is not established",
            ),
          },
        };
      }
      return { item: compileItem(application, version, intent, reference, row), identity };
    },
  );

  // A download is refused through every selected row of it that failed —
  // the download the row belongs to now, and the one its reference was shown
  // under, which is all a row that lost its download id still names.
  const refused = new Set(
    read.flatMap(({ item, identity }, index) => {
      const resolved = selected[index]?.resolved;
      return item.status === "error"
        ? [
            queueDownloadCheck(identity),
            resolved?.ok === true ? resolved.value.downloadCheck : undefined,
          ].filter((check): check is string => check !== undefined)
        : [];
    }),
  );
  // The first selected row of each download acts for all of its rows: one
  // delete resolves the whole download, and a second one for the same
  // download would act again on nothing, or on whatever replaced it.
  const firstOfDownload = new Map<string, string>();
  return {
    items: read.map(({ item, identity }): ItemValidation => {
      if (item.status === "error" || identity === undefined) {
        return item;
      }
      if (refused.has(queueDownloadCheck(identity) ?? "")) {
        return {
          status: "error",
          reference: item.reference,
          error: toolError(
            "conflict",
            application,
            "another selected queue item of the same download could not be validated, so the download is not resolved through this one",
          ),
        };
      }
      if (item.transition.action.kind !== "upstream") {
        return item;
      }
      const download = byDownload.get(identity) ?? [];
      const first = firstOfDownload.get(identity);
      if (first !== undefined) {
        return { ...item, download, sameDownloadAs: first };
      }
      firstOfDownload.set(identity, item.reference);
      return { ...item, download };
    }),
  };
}

/**
 * Reads one selected row's current state and compiles its transition.
 *
 * The read is the focused one: `queue/details` scoped to the media record the
 * reference retained, which is why that association is retained at all. A row
 * that is no longer there is a stale reference rather than a conflict — the
 * remedy is to run the query that produced the reference again.
 */
async function readItem(
  invocation: OperationInvocation,
  application: MediaApplication,
  profile: MediaProfile,
  version: string,
  intent: QueueResolveIntentInput,
  reference: string,
  snapshot: () => Promise<QueueSnapshot>,
): Promise<ItemValidation> {
  const resolved = resolveQueueReference(invocation.state.references, reference, application, {
    requireKind: queueIntentItemKind(intent.intent),
    property: "items",
  });
  if (!resolved.ok) {
    return { status: "error", reference, error: resolved.error };
  }

  let current: QueueItem | undefined;
  try {
    // A row naming no record, where the application acts on whole downloads,
    // is looked for in one read of the whole queue: no scoped read can find
    // it, and a miss in a read that did not hold the whole queue is not the
    // row gone.
    if (profile.downloadScope.kind === "download" && resolved.value.mediaId === undefined) {
      const read = await snapshot();
      if (read.status !== "complete") {
        return {
          status: "error",
          reference,
          error: toolError(
            "conflict",
            application,
            "that queue item names no record, and the queue did not answer whole within this server's queue scan bound, so whether it is still queued is not established; nothing was sent",
          ),
        };
      }
      current = read.rows.find((row) => row.context.queueItemId === resolved.value.queueItemId);
    } else {
      current = await readQueueDetails(
        invocation.adapter.client,
        {
          view: "queue_details",
          detail: "summary",
          paging: { pageSize: 1 },
          queueItemId: resolved.value.queueItemId,
          mediaId: resolved.value.mediaId,
        },
        profile,
      );
    }
  } catch (error) {
    return { status: "error", reference, error: toolErrorForThrown(error, application) };
  }

  if (current === undefined) {
    return {
      status: "error",
      reference,
      error: toolError(
        "stale_reference",
        application,
        "that queue item is no longer in this instance's queue",
      ),
    };
  }

  return compileItem(application, version, intent, reference, current);
}

/** Compiles one selected row's transition from a read of that row. */
function compileItem(
  application: MediaApplication,
  version: string,
  intent: QueueResolveIntentInput,
  reference: string,
  current: QueueItem,
): ItemValidation {
  const observed = observedFrom(current);
  const compilation = compileQueueTransition({
    application,
    version,
    intent: intent.intent,
    observed,
    ...("replacementSearch" in intent ? { replacementSearch: intent.replacementSearch } : {}),
  });
  return compilation.status === "compiled"
    ? {
        status: "ok",
        reference,
        transition: compilation.transition,
        observed,
        downloadIdentity: current.origin?.downloadIdentity,
      }
    : { status: "error", reference, error: compilation.error };
}

/**
 * Reads everything a queue resolution depends on.
 *
 * The dispatcher runs this before plan mode and again before a planned apply, so
 * it is both the facts a plan is fingerprinted against and the immediate
 * current-state validation a direct apply performs. Nothing here mutates
 * anything: every call it makes is a GET.
 */
export const queueResolvePreconditions: PreconditionReader = async (invocation) => {
  const application = invocation.application;
  if (!isMediaApplication(application)) {
    return blocked(
      toolError(
        "unsupported_capability",
        application,
        "this application has no managed-download queue",
      ),
    );
  }

  const parsed = queueResolveIntentSchema.safeParse(invocation.input);
  if (!parsed.success) {
    return blocked(
      toolError(
        "invalid_input",
        application,
        "the arguments do not match the arr_queue_resolve input schema",
      ),
    );
  }
  const intent = parsed.data;

  // Probed here because the compiled flags are gated on the instance's own
  // version and the invocation does not carry the one the dispatcher already
  // read. It is a single bounded GET on a mutation path, and compiling against
  // the recorded minimum instead would defeat the gate entirely: that value is
  // newer than every flag minimum, so every instance would pass.
  const capability = await invocation.adapter.probe();
  if (capability.status === "unavailable") {
    // Built by the shared helper rather than by hand: an upstream failure's
    // message already names the application it came from, so prefixing it again
    // produced "sonarr: sonarr: ...", which misrepresents where the message was
    // written. The helper also maps the failure kind onto the right code, which
    // hand-writing `unavailable_application` here quietly assumed.
    return blocked(toolErrorForUpstreamFailure(capability.failure, application));
  }

  const profile = profileFor(application);
  // A tracked download, where the application acts on whole downloads, is read
  // whole; every other row is read on its own.
  let scoped: { items: readonly ItemValidation[] } | { blocked: ToolError };
  if (
    profile.downloadScope.kind === "download" &&
    queueIntentItemKind(intent.intent) === "tracked_download"
  ) {
    scoped = await readFromQueue(invocation, application, profile, capability.version, intent);
  } else {
    // Where the application acts on whole downloads, a row selected twice is
    // acted on once here too; Sonarr and Radarr keep the selection as given.
    const references =
      profile.downloadScope.kind === "download" ? [...new Set(intent.items)] : intent.items;
    const snapshot = queueSnapshotReader(invocation.adapter.client, application);
    const read: ItemValidation[] = [];
    for (const reference of references) {
      read.push(
        await readItem(
          invocation,
          application,
          profile,
          capability.version,
          intent,
          reference,
          snapshot,
        ),
      );
    }
    scoped = { items: read };
  }
  if ("blocked" in scoped) {
    return blocked(scoped.blocked);
  }
  const items = scoped.items;
  const replacementSearch = "replacementSearch" in intent ? intent.replacementSearch : undefined;

  const compiled = items.filter(
    (item): item is { status: "ok" } & ValidatedItem => item.status === "ok",
  );
  const unresolvable = items.length - compiled.length;
  const context: QueueResolveContext = {
    kind: contextKind,
    intent: intent.intent,
    application,
    items,
    // Every selected row compiles the same intent, so the effects are the
    // intent's rather than each row's; the count of rows they apply to is said
    // separately instead of repeating one sentence per item. What each row's
    // whole download covers is the row's own, and follows.
    effects: [
      ...(compiled[0]?.transition.effects ?? []),
      ...compiled.flatMap((item) =>
        item.download === undefined || item.sameDownloadAs !== undefined
          ? []
          : downloadEffects(application, intent.intent, replacementSearch, item.download),
      ),
    ],
    warnings: [
      ...(compiled.length === 0 ? [] : [requestsWarning(compiled)]),
      ...(unresolvable === 0
        ? []
        : [
            `${String(unresolvable)} selected queue item(s) cannot be resolved; see the per-item outcomes`,
          ]),
      ...(compiled[0]?.transition.warnings ?? []),
    ],
    ...("replacementSearch" in intent ? { replacementSearch: intent.replacementSearch } : {}),
  };

  return {
    status: "ok",
    validated: context,
    observations: [
      // The instance's own version belongs in the read set because the compiled
      // flags are gated on it: a plan made against a version that vouches for
      // `changeCategory` must not be applied after a downgrade that does not,
      // silently recompiling into a different request. It is fingerprinted like
      // every other observation, so the plan discloses a digest rather than the
      // version string.
      { key: "instance:version", value: capability.version },
      ...itemObservations(items),
      ...downloadObservations(items),
    ],
  };
};

/**
 * How many selected rows a plan resolves, and how many requests that takes.
 *
 * Rows of one download share its one request, so where any do, the count of
 * requests is said rather than claiming each row is resolved on its own.
 */
function requestsWarning(compiled: readonly ValidatedItem[]): string {
  const shared = compiled.filter((item) => item.sameDownloadAs !== undefined).length;
  return shared === 0
    ? `${String(compiled.length)} queue item(s) will be resolved, each independently`
    : `${String(compiled.length)} queue item(s) will be resolved with ${String(compiled.length - shared)} request(s), one for each download they belong to`;
}

/* -------------------------------------------------------------------------- */
/* Apply                                                                       */
/* -------------------------------------------------------------------------- */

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

/**
 * The note a routed manual import carries.
 *
 * It names the tool to call next and nothing else. The caller already holds the
 * queue reference this transition was compiled from, so the route needs no
 * identifier of its own — and a canonical path, which is what an import
 * inspection is really about, must never appear in a mutation result.
 */
const manualImportNote =
  "nothing was sent for this item; inspect it with arr_import_inspect using the same queue reference, then execute the import separately";

interface AppliedItems {
  readonly outcomes: readonly ItemOutcome[];
  /** The failure, if any, that leaves this mutation's outcome unknown. */
  readonly unresolved?: ToolError | undefined;
  /**
   * How many upstream requests were actually dispatched.
   *
   * Counted rather than inferred, because it is the one thing that can prove
   * nothing was sent. "Every item errored" does not prove it: a single request
   * that timed out produces exactly that, and it was sent.
   */
  readonly dispatched: number;
}

/**
 * Sends one transition and reports that row's own outcome.
 *
 * A routed manual import sends nothing at all and is still a success: it is a
 * transition whose whole effect is to answer where to look next. That is why it
 * is reported `ok` with a note rather than counted as a dispatch — counting it
 * would let a selection of nothing but manual-import routes look like a
 * mutation that was attempted.
 */
async function sendTransition(
  client: UpstreamClient,
  transition: QueueTransition,
): Promise<{ error?: ToolError; warnings: readonly string[]; dispatched: boolean }> {
  const action = transition.action;
  if (action.kind === "inspect") {
    return { warnings: [manualImportNote], dispatched: false };
  }

  try {
    if (action.method === "DELETE") {
      await client.delete(action.path, action.query);
    } else {
      // The grab route binds its identifier from the path and reads no body;
      // the empty object is what the client's `post` requires to send one.
      await client.post(action.path, {}, action.query);
    }
    return { warnings: [], dispatched: true };
  } catch (error) {
    return {
      error: toolErrorForThrown(error, transition.application),
      warnings: [],
      dispatched: true,
    };
  }
}

/**
 * Sends every compiled transition, one at a time, and reports each outcome.
 *
 * Sequential rather than concurrent, and that is the specification's rule rather
 * than a simplification: bulk pending grabs must report each *sequential*
 * outcome, because a caller has to be able to say which of its selections
 * happened. It also keeps a burst of deletes from arriving at one instance at
 * once.
 */
async function applyItems(
  invocation: OperationInvocation,
  context: QueueResolveContext,
): Promise<AppliedItems> {
  const outcomes: ItemOutcome[] = [];
  // The rows whose outcome this call repeated from a receipt rather than sent.
  const replayedReferences = new Set<string>();
  let unresolved: ToolError | undefined;
  let dispatched = 0;

  for (const item of context.items) {
    if (item.status === "error") {
      outcomes.push(itemOutcome(item.reference, item.error, []));
      continue;
    }
    if (item.sameDownloadAs !== undefined) {
      outcomes.push(sharedOutcome(item, outcomes, replayedReferences));
      continue;
    }

    const claim = perItemClaim(invocation, context, item);
    let record: string | undefined;
    if (claim !== undefined) {
      const attempt = invocation.state.applies.begin(claim);
      if (attempt.status === "replayed") {
        // This exact single-item mutation already has a receipt, so nothing is
        // sent for it again and its recorded outcome is repeated. Which outcome
        // that is decides the whole call: a receipt that is not terminal is not
        // a success, and a selection carrying one must not close.
        const replayed = replayedItemOutcome(item.reference, attempt.record);
        if (replayed.unresolved !== undefined && unresolved === undefined) {
          unresolved = replayed.unresolved;
        }
        replayedReferences.add(item.reference);
        outcomes.push(replayed.outcome);
        continue;
      }
      record = attempt.record.reference;
    }

    const sent = await sendTransition(invocation.adapter.client, item.transition);
    if (sent.dispatched) {
      dispatched += 1;
    }

    // A failure the instance demonstrably refused is that item's error and
    // nothing more. One that does not prove the request was ignored leaves the
    // outcome unknown — and that is the case worth asking upstream about, right
    // now, while this call still holds the state the mutation was compiled
    // against.
    if (sent.error !== undefined && !toolErrorProvesNoEffect(sent.error.code)) {
      const settled = await reconcileLostItem(invocation, context, item, sent.error);
      if (settled.unresolved !== undefined && unresolved === undefined) {
        unresolved = settled.unresolved;
      }
      if (record !== undefined) {
        invocation.state.applies.settle(record, settled.settlement);
      }
      outcomes.push(settled.outcome);
      continue;
    }

    const outcome = itemOutcome(item.reference, sent.error, sent.warnings);
    if (record !== undefined) {
      invocation.state.applies.settle(record, settlementForItem(sent.error, outcome));
    }
    outcomes.push(outcome);
  }

  return { outcomes, unresolved, dispatched };
}

/**
 * The outcome of a row resolved by an earlier row's request for the same
 * download: that row's outcome, stated as such. Nothing was sent for it.
 *
 * Only a request this call sent is shared. Where the earlier row's outcome was
 * replayed from a receipt, no request was sent for the download now queued —
 * which may be the same download queued again under the same ids — so the row
 * is refused rather than reported resolved by something that happened before.
 */
function sharedOutcome(
  item: { readonly status: "ok" } & ValidatedItem,
  outcomes: readonly ItemOutcome[],
  replayed: ReadonlySet<string>,
): ItemOutcome {
  if (item.sameDownloadAs !== undefined && replayed.has(item.sameDownloadAs)) {
    return itemOutcome(
      item.reference,
      toolError(
        "conflict",
        item.observed.application,
        `no request was sent in this call for the download this queue item belongs to: ${item.sameDownloadAs} was answered from an earlier receipt, and the download may have been queued again since; take fresh queue references and resolve it again`,
      ),
      [],
    );
  }
  const shared = outcomes.find((outcome) => outcome.reference === item.sameDownloadAs);
  const note = `this queue item belongs to the same download as ${String(item.sameDownloadAs)}, whose one request resolves the whole download; nothing was sent for this item, and it reports that request's outcome`;
  return shared === undefined
    ? itemOutcome(
        item.reference,
        toolError(
          "conflict",
          item.observed.application,
          "the request for this queue item's download has no outcome to report",
        ),
        [note],
      )
    : itemOutcome(item.reference, shared.error, [...shared.warnings, note]);
}

/**
 * Asks authoritative state what a lost request actually did.
 *
 * This is where reconciliation is reached in production. It runs the moment a
 * request's answer is lost, which is the moment this server knows most: the
 * state the mutation was compiled against is still in hand, so the row can be
 * compared to it rather than to a second, later reading of itself.
 *
 * Only one of the ladder's three verdicts is acted on here, and the asymmetry
 * is the point.
 *
 * A row that has **left the queue** settles the item succeeded: every one of
 * these transitions asks for the row to go, so its absence establishes what a
 * delivered response would have.
 *
 * A row **still queued exactly as it was** does *not* settle the item failed,
 * even though {@link reconcileTarget} reports that verdict for it. This runs
 * moments after the answer went missing, which is precisely when an instance
 * that did process the request may not yet answer its queue any differently —
 * so an unchanged row is weak evidence here, not proof that nothing arrived.
 * And `failed` is the one settlement a later identical attempt may reuse, so
 * acting on it would license re-sending a mutation that may already have
 * applied. That is the direction this project never rounds in. The same verdict
 * is safe for the store's own reconciliation later, once the race has passed.
 *
 * Everything else — an unreadable queue, a row that moved without an
 * attributable event — is undecided by construction.
 *
 * So the two cases that are not a confirmed success both keep the item
 * outcome-unknown and return the failure that keeps the whole call's receipt
 * reconcilable.
 */
async function reconcileLostItem(
  invocation: OperationInvocation,
  context: QueueResolveContext,
  item: { readonly status: "ok" } & ValidatedItem,
  lost: ToolError,
): Promise<{
  outcome: ItemOutcome;
  settlement: ApplySettlement;
  unresolved?: ToolError | undefined;
}> {
  const verdict = await reconcileTarget(
    {
      client: invocation.adapter.client,
      application: context.application,
      intent: context.intent,
      targets: [],
      ...(context.replacementSearch === undefined
        ? {}
        : { replacementSearch: context.replacementSearch }),
    },
    {
      reference: item.reference,
      queueItemId: item.observed.queueItemId,
      mediaId: item.observed.mediaId,
      observedStatus: item.observed.status,
      observedTrackedState: item.observed.trackedState,
      downloadIdentity: item.downloadIdentity,
      downloadRows: downloadRowsOf(item),
    },
    queueSnapshotReader(invocation.adapter.client, context.application),
  );

  if (verdict === "succeeded") {
    const outcome = itemOutcome(item.reference, undefined, [
      "the answer to this request was lost, and upstream state confirms it was applied",
    ]);
    // Settled carrying this item's own outcome, because a receipt is the whole
    // of what a repeat is answered from: a later single-item apply is replayed
    // from this record, and one that kept only its state would answer with a
    // bare success where this call had said more.
    return { outcome, settlement: { status: "succeeded", items: [outcome] } };
  }

  // Both remaining verdicts land here, including `failed`; the reason this
  // function reads that one more conservatively than the ladder writes it is
  // above, and is stated once so the two cannot drift apart.
  const outcome = itemOutcome(item.reference, lost, [
    "the answer to this request was lost and upstream state could not establish what it did",
  ]);
  return {
    outcome,
    settlement: { status: "outcome_unknown", error: lost, items: [outcome] },
    unresolved: lost,
  };
}

/**
 * The claim one item's own apply record is created from, or `undefined` where
 * it needs none.
 *
 * Two cases need none, and they are decided differently on purpose. A
 * transition that sends nothing — the routed manual import — performs no egress
 * at all, so it is excluded by what it *is* rather than by any runtime count. A
 * selection of exactly one item is excluded because the dispatcher's own record
 * is already keyed on that same single-item intent, so creating a second one
 * here would collide with it, be answered as a replay, and stop the mutation
 * being sent at all.
 *
 * For everything else the key is the calling intent narrowed to this one item,
 * which is deliberately the identical key a caller would produce by applying
 * that item on its own. That is what makes the two reach one receipt: an item
 * already resolved inside a bulk call is not sent again when it is later named
 * alone.
 */
function perItemClaim(
  invocation: OperationInvocation,
  context: QueueResolveContext,
  item: { readonly status: "ok" } & ValidatedItem,
): BeginApplyInput | undefined {
  // Decided from this transition's own kind, not from how many items happen to
  // be sending. An inspect transition performs no upstream request at all, so
  // it is categorically not a claiming operation and a record for it would
  // stand for a mutation that never existed.
  if (item.transition.action.kind === "inspect") {
    return undefined;
  }

  // Decided by how many items the *selection* names, not by how many of them
  // will send. Those are different questions, and using the second one left a
  // selection of one valid row beside one stale row with no record for the row
  // that did send — so a later direct apply of it, whose key differs from this
  // call's, would have sent it a second time. A mixed selection of inspect and
  // sending rows therefore still claims for the rows that send.
  if (context.items.length < 2) {
    return undefined;
  }
  const input = invocation.input;
  return {
    tool: "arr_queue_resolve",
    variant: context.intent,
    application: context.application,
    intent:
      typeof input === "object" && input !== null
        ? { ...(input as Record<string, unknown>), items: [item.reference] }
        : { items: [item.reference] },
  };
}

const replayedNote =
  "this item was already applied by this server; its existing receipt is repeated and nothing was sent again";

/**
 * How a replayed per-item receipt is reported, and whether it holds the call
 * open.
 *
 * Only a terminal success is reported as one. The two non-terminal states are
 * the reason this is a function rather than a ternary:
 *
 * - `outcome_unknown` means an earlier attempt at this exact item may have
 *   applied and nobody established what it did. Reporting it as this call's
 *   success would close a selection containing an unresolved mutation, so it is
 *   reported as an error *and* returned as the failure that keeps the call's own
 *   receipt outcome-unknown. That precedence is the project's rule, not a local
 *   choice: an unknown outcome outranks every other settlement.
 * - `applying` means another attempt is in flight right now. Nothing about it is
 *   established either, so it is treated exactly the same way. It carries no
 *   stored error of its own, which is precisely why reading `record.error` and
 *   calling an absent one a success would have been wrong.
 *
 * What is reported is the outcome the receipt **retained**, not one rebuilt
 * from its state. The two are not the same answer: an item whose lost response
 * was reconciled against upstream state recorded *why* it counts as applied,
 * and a rebuilt outcome would replace that with a bare "already applied". The
 * receipt is the whole of what a repeat is answered from, so the repeat says
 * what the receipt says, with the replay note added to it.
 */
function replayedItemOutcome(
  reference: string,
  record: ApplyRecord,
): { outcome: ItemOutcome; unresolved?: ToolError | undefined } {
  const retained = record.items?.[0];
  const replayWarnings = [...(retained?.warnings ?? []), replayedNote];

  if (record.state === "succeeded") {
    return { outcome: itemOutcome(reference, undefined, replayWarnings) };
  }

  const error =
    retained?.error ??
    record.error ??
    createToolError({
      code: "conflict",
      message: `${record.application}: another apply of this exact queue item is still in flight, so its outcome is not established`,
      application: record.application,
    });
  return {
    outcome: itemOutcome(reference, error, replayWarnings),
    // A `failed` receipt is the one terminal refusal, and `begin` would have
    // let this attempt proceed rather than replaying it — so anything reaching
    // here is unresolved by definition.
    unresolved: error,
  };
}

/**
 * How one item's own record settles.
 *
 * The same three answers the call-level receipt uses, decided per item because
 * that is the whole point of having one per item: a request that was sent and
 * whose answer was lost stays reconcilable on its own, rather than being
 * absorbed into a batch verdict that says nothing about which item it was.
 */
function settlementForItem(error: ToolError | undefined, outcome: ItemOutcome): ApplySettlement {
  if (error === undefined) {
    return { status: "succeeded", items: [outcome] };
  }
  // A `failed` settlement deliberately carries no outcomes: it is the one state
  // nothing is ever answered from, because the next identical attempt re-runs
  // the mutation and produces outcomes of its own.
  return toolErrorProvesNoEffect(error.code)
    ? { status: "failed", error }
    : { status: "outcome_unknown", error, items: [outcome] };
}

/**
 * Plans and applies queue transitions.
 *
 * Plan mode discloses what an apply would request and predicts only what the
 * state it just read says will follow. Apply mode sends the transitions the
 * precondition reader compiled, so each row is acted on exactly as it was
 * validated.
 */
export const queueResolveHandler: OperationHandler = async (invocation) => {
  const context = invocation.validated;
  if (!isQueueResolveContext(context)) {
    return {
      status: "error",
      error: createToolError({
        code: "conflict",
        message: `${invocation.application}: the current state of this mutation was not validated`,
        application: invocation.application,
      }),
    };
  }

  const compiled = context.items.filter((item) => item.status === "ok").length;

  if (invocation.mode === "plan") {
    return {
      status: "ok",
      plan: {
        requestedEffects: context.effects,
        // Nothing is predicted when no selected row can be resolved: an apply
        // would send nothing, and predicting the effects anyway would overstate
        // what the plan is going to do.
        predictedEffects: compiled === 0 ? [] : context.effects,
        warnings: context.warnings,
      },
      items: context.items.map((item) =>
        item.status === "error"
          ? itemOutcome(item.reference, item.error, [])
          : itemOutcome(
              item.reference,
              undefined,
              item.transition.action.kind === "inspect"
                ? [manualImportNote]
                : item.sameDownloadAs === undefined
                  ? []
                  : [
                      `this queue item belongs to the same download as ${item.sameDownloadAs}, which is resolved once for both`,
                    ],
            ),
      ),
    };
  }

  const applied = await applyItems(invocation, context);
  // Recorded as never having happened only when this server can show it: no
  // request was dispatched at all, and every selection failed before one could
  // be. Both halves are needed, because "every item errored" is equally true of
  // one write that timed out — and rounding that to "definitely did not happen"
  // is the one direction a receipt must never take.
  const unattempted =
    applied.dispatched === 0 &&
    applied.outcomes.length > 0 &&
    applied.outcomes.every((item) => item.status === "error")
      ? applied.outcomes[0]?.error
      : undefined;

  // Everything that was sent came back refused, and nothing is unresolved. The
  // call has to settle `failed` rather than `succeeded`, because `failed` is the
  // one state the record store lets a later identical attempt reuse — and an
  // instance that demonstrably refused every request is exactly the case a
  // caller should be able to correct and retry. Settling it as a success would
  // answer that retry from a receipt for a mutation that never happened, and
  // would make a transient refusal permanent for that exact input. Returning an
  // error is how a handler reaches that settlement, and the per-item outcomes
  // travel with it.
  if (
    applied.unresolved === undefined &&
    unattempted === undefined &&
    applied.dispatched > 0 &&
    applied.outcomes.length > 0 &&
    applied.outcomes.every((item) => item.status === "error")
  ) {
    const refusal = applied.outcomes[0]?.error;
    if (refusal !== undefined) {
      return { status: "error", error: refusal, items: applied.outcomes };
    }
  }

  return {
    status: "ok",
    items: applied.outcomes,
    effects: context.effects,
    warnings: context.warnings,
    ...(applied.unresolved === undefined ? {} : { outcomeUnknown: applied.unresolved }),
    ...(unattempted === undefined ? {} : { unattempted }),
  };
};

/* -------------------------------------------------------------------------- */
/* Reconciliation                                                              */
/* -------------------------------------------------------------------------- */

/**
 * One row a lost apply may or may not have resolved.
 *
 * The state the apply observed immediately before sending is carried here, and
 * that is what makes reconciliation decidable without comparing this process's
 * clock to the instance's: the question is whether the row moved from what the
 * mutation was compiled against, not whether something happened after some
 * timestamp.
 */
export interface QueueReconciliationTarget {
  /** The opaque queue reference this row was selected by. */
  readonly reference: string;
  readonly queueItemId: number;
  readonly mediaId?: number | undefined;
  readonly observedStatus: QueueStatus;
  readonly observedTrackedState?: TrackedDownloadState | undefined;
  /**
   * The salted digest of the download-client identifier this row named, where
   * upstream named one.
   *
   * It is what ties a history record to *this* download rather than to the
   * series it belongs to, and it is the only reason corroboration can claim
   * anything at all. It is a process-local digest, never the identifier itself,
   * and it lives only in this reader's closure — nothing here reaches a tool
   * result, a plan, or a receipt.
   */
  readonly downloadIdentity?: string | undefined;
  /**
   * Every row of the download this row belongs to, by queue id, where one
   * request resolves the whole download: the request is shown applied only
   * once every one of them has left the queue.
   */
  readonly downloadRows?: readonly number[] | undefined;
}

export interface QueueReconciliationOptions {
  readonly client: UpstreamClient;
  readonly application: MediaApplication;
  readonly intent: QueueResolveIntent;
  readonly targets: readonly QueueReconciliationTarget[];
  readonly replacementSearch?: ReplacementSearch | undefined;
}

/** What authoritative state says about one row of a lost apply. */
type TargetVerdict = "succeeded" | "failed" | "indeterminate";

/**
 * How many corroborating records one reconciliation reads.
 *
 * Small on purpose: corroboration only ever has to find a record about one media
 * association, and a reconciliation that paged through a long history would cost
 * more than the mutation it is explaining.
 */
const corroborationPageSize = 50;

/**
 * Reads the queue row a target names, or says the read itself failed.
 *
 * `absent` is the answer a verdict is decided from, because every queue
 * transition that sends anything asks for the row to leave the queue. It is not
 * by itself proof that *this* request removed it — {@link reconcileTarget}
 * reasons about what absence does and does not establish, and this function
 * only reports what it read.
 */
async function readTargetRow(
  options: QueueReconciliationOptions,
  target: QueueReconciliationTarget,
): Promise<
  { status: "present"; item: QueueItem } | { status: "absent" } | { status: "unreadable" }
> {
  try {
    const item = await readQueueDetails(
      options.client,
      {
        view: "queue_details",
        detail: "summary",
        paging: { pageSize: 1 },
        queueItemId: target.queueItemId,
        mediaId: target.mediaId,
      },
      profileFor(options.application),
    );
    return item === undefined ? { status: "absent" } : { status: "present", item };
  } catch {
    return { status: "unreadable" };
  }
}

/**
 * Reads a target from one read of the whole queue, where the application acts
 * on whole downloads.
 *
 * Absent only when the read holds the whole queue and none of the download's
 * rows is in it — neither a row the plan read nor any other row carrying the
 * same download's digest, which a download queued again after the request
 * would: a row a read could not hold, beyond the bound or in an answer that
 * does not add up, is never shown gone. A row of the download still queued is
 * reported present.
 */
async function readFromSnapshot(
  snapshot: () => Promise<QueueSnapshot>,
  target: QueueReconciliationTarget,
): Promise<
  { status: "present"; item: QueueItem } | { status: "absent" } | { status: "unreadable" }
> {
  let read: QueueSnapshot;
  try {
    read = await snapshot();
  } catch {
    return { status: "unreadable" };
  }
  if (read.status !== "complete") {
    return { status: "unreadable" };
  }
  const ids = new Set(target.downloadRows ?? [target.queueItemId]);
  const identity = target.downloadIdentity;
  const held = read.rows.find(
    (row) =>
      ids.has(row.context.queueItemId) ||
      (identity !== undefined && row.origin?.downloadIdentity === identity),
  );
  return held === undefined ? { status: "absent" } : { status: "present", item: held };
}

/**
 * Whether the application recorded an event naming *this* download.
 *
 * Attribution is the whole difficulty, and the download identity is what
 * supplies it. A history event for the same series proves nothing: series have
 * many downloads and histories are long, so a record from last week would read
 * as evidence for a mutation sent a minute ago. The identity is the salted
 * digest of the download-client identifier — the same correlation the bounded
 * diagnosis already joins on — so an event carrying it is an event about the
 * download this row stands for and no other.
 *
 * The read is still scoped to the media record, because that is what keeps it
 * bounded; the identity decides, and the scope only decides how much is read.
 */
async function hasDownloadEvent(
  options: QueueReconciliationOptions,
  target: QueueReconciliationTarget,
  events: readonly HistoryEventType[],
): Promise<boolean> {
  const mediaId = target.mediaId;
  const identity = target.downloadIdentity;
  if (mediaId === undefined || identity === undefined) {
    return false;
  }

  try {
    const page = await readMediaHistory(
      options.client,
      { offset: 0, pageSize: corroborationPageSize },
      {
        view: "history",
        detail: "summary",
        paging: { pageSize: corroborationPageSize },
        mediaIds: [mediaId],
      },
      profileFor(options.application),
    );
    return page.items.some(
      (record) => record.downloadIdentity === identity && events.includes(record.eventType),
    );
  } catch {
    return false;
  }
}

/**
 * Corroborates an ambiguous row against the records a transition leaves behind.
 *
 * Reached only when the row is still in the queue but no longer in the state the
 * mutation was compiled against — so something happened, and the question is
 * whether this mutation did it.
 *
 * Only history is consulted, and only by download identity. The other two
 * authoritative sources were considered and are deliberately not read here,
 * because neither can be tied to this apply:
 *
 * - A **blocklist** record carries no download identity, and the only other
 *   things that could match it are the release title and the media association.
 *   The title is upstream text this server does not retain, and the media
 *   association alone would let a release blocked for the same series last week
 *   settle an unknown outcome from a minute ago.
 * - A **command** is instance-wide. A search running now may have been started
 *   by a scheduled task, by another caller, or by an unrelated grab, and "a
 *   search exists" is true of most instances most of the time.
 *
 * Reading either and calling it corroboration would manufacture confidence
 * rather than establish it, and an unknown outcome reported as a success is the
 * one direction a receipt must never round in.
 */
async function corroborate(
  options: QueueReconciliationOptions,
  target: QueueReconciliationTarget,
): Promise<TargetVerdict> {
  switch (options.intent) {
    case "ignore_tracking":
      return (await hasDownloadEvent(options, target, ["download_ignored"]))
        ? "succeeded"
        : "indeterminate";
    case "remove_from_client_and_delete_data":
    case "blocklist_and_remove":
      return (await hasDownloadEvent(options, target, ["download_failed", "download_ignored"]))
        ? "succeeded"
        : "indeterminate";
    case "force_pending_grab":
      return (await hasDownloadEvent(options, target, ["grabbed", "release_grabbed"]))
        ? "succeeded"
        : "indeterminate";
    default:
      // A category change, a pending removal, and a pending blocklisting leave
      // no record this server can attribute to this download, so an ambiguous
      // row stays unknown rather than being guessed into a verdict.
      return "indeterminate";
  }
}

/**
 * What authoritative state says about one row.
 *
 * The ladder is deliberate.
 *
 * **Gone from the queue is read as succeeded**, and that is a decision worth
 * stating rather than assuming. It is not proof that *this* request removed the
 * row: another caller, or an operator at the application's own interface, could
 * have removed it inside the window between the lost answer and this read. It is
 * read as success anyway because it is exactly as much as a delivered response
 * would have established — every one of these transitions asks for the row to
 * leave the queue, and an acknowledged 200 says the application accepted that
 * request, never that the download client acted on it. Refusing to settle here
 * would leave every lost outcome permanently unknown, which is the same as
 * having no reconciliation at all.
 *
 * **Still there, in exactly the state the mutation was compiled against, is read
 * as failed.** Nothing moved, so nothing arrived. This is the only path to
 * `failed`, and it rests on the row itself rather than on the absence of a
 * corroborating record — because a record that is missing is not evidence that
 * nothing happened.
 *
 * **Still there but moved** is the ambiguous case, and only it reaches
 * {@link corroborate}, which can raise the verdict to succeeded and can never
 * lower it.
 *
 * Where the application acts on whole downloads, the row is looked for in one
 * read of the whole queue, **gone** means every row of its download is gone
 * from a read that holds the whole queue, and a download any row of which is
 * still queued stays undecided: one request resolves all of them, so a row
 * still there says the request was not seen to apply.
 */
async function reconcileTarget(
  options: QueueReconciliationOptions,
  target: QueueReconciliationTarget,
  snapshot: () => Promise<QueueSnapshot>,
): Promise<TargetVerdict> {
  // A row of a whole download is read with the rest of its download, and so
  // is a row of such an application that names no record, which no scoped read
  // can find and one page of the queue can only miss. Any other row is read on
  // its own, as it always was.
  const wholeQueue =
    target.downloadRows !== undefined ||
    (profileFor(options.application).downloadScope.kind === "download" &&
      target.mediaId === undefined);
  const row = wholeQueue
    ? await readFromSnapshot(snapshot, target)
    : await readTargetRow(options, target);
  if (row.status === "unreadable") {
    return "indeterminate";
  }
  if (row.status === "absent") {
    return "succeeded";
  }
  // A row of a download still queued beside it — or the row itself — says
  // the download was not seen resolved, and nothing here can say it was not.
  if (target.downloadRows !== undefined) {
    return "indeterminate";
  }

  const observed = observedFrom(row.item);
  const unchanged =
    observed.status === target.observedStatus &&
    observed.trackedState === target.observedTrackedState;
  return unchanged ? "failed" : await corroborate(options, target);
}

/**
 * The queue's reconciliation reader.
 *
 * Supplied here because this is the change that knows where to look, which is
 * what {@link ApplyReconciliation} says such a reader is for. It is only ever
 * run against an outcome-unknown record: the store refuses to re-open a settled
 * one, and re-reads the record after this reader returns, so a concurrent
 * settlement that observed the mutation itself is never overwritten by one that
 * observed only its aftermath.
 *
 * A bulk apply settles only when every row agrees. One row succeeding and
 * another failing is a partial outcome, and there is no honest single verdict
 * for it — so it stays `indeterminate`, and the record stays reconcilable rather
 * than being rounded to whichever answer came first.
 */
export function createQueueReconciliationReader(
  options: QueueReconciliationOptions,
): (record: ApplyRecord) => Promise<ApplyReconciliation> {
  return async (record: ApplyRecord): Promise<ApplyReconciliation> => {
    // A row the apply refused without sending anything — one beside a row
    // whose outcome was replayed rather than sent, say — has no lost outcome:
    // its refusal stands, whatever its download has since become.
    const refused = new Set(
      (record.items ?? []).flatMap((outcome) =>
        outcome.error !== undefined && toolErrorProvesNoEffect(outcome.error.code)
          ? [outcome.reference]
          : [],
      ),
    );
    const targets = options.targets.filter((target) => !refused.has(target.reference));
    if (targets.length === 0) {
      return { status: "indeterminate" };
    }

    const snapshot = queueSnapshotReader(options.client, options.application);
    const verdicts: TargetVerdict[] = [];
    for (const target of targets) {
      verdicts.push(await reconcileTarget(options, target, snapshot));
    }

    if (verdicts.every((verdict) => verdict === "succeeded")) {
      // The outcomes the record retained were written by the attempt whose
      // answer was lost, so they say so. Reconciliation has since established
      // what each of these items actually did, and returning that keeps the
      // record from reporting a success beside outcomes that contradict it.
      // Only the reconciled items are rewritten: a record can also hold
      // outcomes for selections that never reached an upstream request, and
      // those are still true.
      const reconciled = new Map(
        targets.map((target) => [
          target.reference,
          itemOutcome(target.reference, undefined, [
            "the outcome of this request was lost and upstream state has since confirmed it was applied",
          ]),
        ]),
      );
      const items = (record.items ?? [...reconciled.values()]).map(
        (outcome) => reconciled.get(outcome.reference) ?? outcome,
      );
      return { status: "succeeded", items };
    }
    if (verdicts.every((verdict) => verdict === "failed")) {
      return {
        status: "failed",
        error: toolError(
          "conflict",
          options.application,
          "every selected queue item is still queued in the state this mutation was compiled against, so the request did not take effect",
        ),
      };
    }
    return { status: "indeterminate" };
  };
}

/**
 * The reconciliation targets one validated selection stands for.
 *
 * Built from the precondition reader's own context, so what reconciliation
 * compares against is exactly what the mutation was compiled from rather than a
 * second, later reading of the same rows.
 *
 * Only rows whose transition sends something are targets. A routed manual
 * import makes no upstream request, so there is no lost outcome to reconcile
 * for it — the same reason it claims no apply record of its own. A row resolved
 * by another row's request for the same download is a target all the same: it
 * sent nothing of its own, but its outcome is that request's, and what upstream
 * now holds for it is what reconciles it.
 */
export function reconciliationTargetsFor(validated: unknown): readonly QueueReconciliationTarget[] {
  if (!isQueueResolveContext(validated)) {
    return [];
  }
  return validated.items
    .filter((item): item is { status: "ok" } & ValidatedItem => item.status === "ok")
    .filter((item) => item.transition.action.kind === "upstream")
    .map((item) => ({
      reference: item.reference,
      queueItemId: item.observed.queueItemId,
      mediaId: item.observed.mediaId,
      observedStatus: item.observed.status,
      observedTrackedState: item.observed.trackedState,
      downloadIdentity: item.downloadIdentity,
      downloadRows: downloadRowsOf(item),
    }));
}

/** Every row of the download a selected row belongs to, by queue id, where it has one. */
function downloadRowsOf(item: ValidatedItem): readonly number[] | undefined {
  return item.download?.map((row) => row.context.queueItemId);
}

/**
 * One read of the whole queue, made the first time it is asked for and shared
 * by every row one validation or reconciliation reads from it: a selection of
 * many rows is one read, not one per row. A read that failed fails each row
 * that asks for it.
 */
function queueSnapshotReader(
  client: UpstreamClient,
  application: MediaApplication,
): () => Promise<QueueSnapshot> {
  let read: Promise<QueueSnapshot> | undefined;
  return () => {
    read ??= readQueueSnapshot(client, profileFor(application));
    return read;
  };
}
