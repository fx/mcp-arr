import { type DownloadEvent, readWholeHistory } from "../adapters/activity/changes.js";
import {
  type MediaProfile,
  profileFor,
  type QueueSnapshot,
  type QueueSnapshotRow,
  readQueueDetails,
  readQueueRow,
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
import type { DownloadWrite } from "../state/download-writes.js";
import type { PreconditionRead, ReadSetObservation } from "../state/plans.js";
import { queueDownloadCheck, resolveQueueReference } from "./activity-references.js";
import {
  createToolError,
  type ToolError,
  toolErrorForRoute,
  toolErrorForThrown,
  toolErrorForUpstreamFailure,
  toolErrorPolicy,
  toolErrorProvesNoEffect,
} from "./errors.js";
import {
  hasReplacementReply,
  refreshPending,
  reserveQueueRemoval,
  sourceBarriers,
  sourceConflict,
  unansweredReplacement,
} from "./media/downloads.js";
import type { OperationHandler, OperationInvocation, PreconditionReader } from "./operations.js";
import type { Effect, ItemOutcome } from "./results.js";
import { type QueueResolveIntentInput, queueResolveIntentSchema } from "./schemas/activity.js";
import { repeatSendsNothing, withUnknownOutcomeAdvice } from "./unknown-outcome.js";

/**
 * The `arr_queue_resolve` plan, apply, and reconciliation behavior.
 *
 * The division of labour matches `arr_library_change`, and for the same reason.
 * Everything that decides whether a mutation may run happens in the precondition
 * reader: references become upstream identities, the row's *current* state is
 * read back from the instance, and the transition is compiled from what was just
 * read. The dispatcher fingerprints that read for a plan and compares it again
 * before a planned apply. A destructive whole-download transition must also
 * reserve the source at dispatch, since import claims can change at any time.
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
   * The row's salted download digest, kept for source claims and reconciliation.
   *
   * It is deliberately not part of {@link ObservedQueueItem}: compilation must
   * not see a download identifier in any form.
   */
  readonly downloadIdentity?: string | undefined;
  /**
   * Every row of the download this row belongs to, where the application acts
   * on a whole download and the transition sends something: what the plan
   * discloses and fingerprints as the delete's extent. Only a download of this
   * one row is resolved, so it is this row alone.
   */
  readonly download?: readonly QueueItem[] | undefined;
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
  /** What to know of the effects, which holds only where some item is resolved. */
  readonly warnings: readonly string[];
  /** That a reference was named more than once, if one was. */
  readonly repeated: readonly string[];
  readonly replacementSearch?: ReplacementSearch | undefined;
  /**
   * By item reference, what its request can be confirmed against. Filled as
   * each is sent; no event can confirm an item without an entry.
   */
  readonly baselines: Map<string, WriteBaseline>;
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
 * The selected references, or the refusal of a selection that names one row by
 * two different references.
 *
 * A reference repeated is acted on once, under the call's own receipt, as a
 * selection of it alone would be. Two different references to one row — minted
 * by separate reads — are refused outright, with nothing sent: which of them
 * the row's outcome is reported under, and which of them a later apply of one
 * alone would find a receipt for, would otherwise depend on their order. A
 * reference that does not resolve keeps its place and its own error.
 */
function distinctReferences(
  invocation: OperationInvocation,
  application: MediaApplication,
  intent: QueueResolveIntentInput,
):
  | {
      readonly selected: readonly {
        reference: string;
        resolved: ReturnType<typeof resolveQueueReference>;
      }[];
    }
  | { readonly blocked: ToolError } {
  const selected = intent.items.map((reference) => ({
    reference,
    resolved: resolveQueueReference(invocation.state.references, reference, application, {
      requireKind: queueIntentItemKind(intent.intent),
      property: "items",
    }),
  }));
  const rows = selected.flatMap(({ resolved }) =>
    resolved.ok ? [resolved.value.queueItemId] : [],
  );
  return new Set(rows).size < rows.length
    ? {
        blocked: toolError(
          "invalid_input",
          application,
          "two of the selected references name the same queue item; name each queue item once",
        ),
      }
    : { selected };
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
 * stale reference; one that names no download, or whose id another row of the
 * read also carries, is a conflict, since what resolving it acts on is not
 * established.
 *
 * One call resolves one tracked download, and only a download of exactly one
 * row. Deleting one row of a
 * download acts on every album and artist it covers, and resolving several
 * rows of one download through one request — sharing its outcome, its claim,
 * and its reconciliation — is deferred to a change of its own; such a row is
 * refused, with nothing sent.
 */
async function readFromQueue(
  invocation: OperationInvocation,
  application: MediaApplication,
  version: string,
  intent: QueueResolveIntentInput,
): Promise<{ items: readonly ItemValidation[] } | { blocked: ToolError }> {
  const distinct = distinctReferences(invocation, application, intent);
  if ("blocked" in distinct) {
    return distinct;
  }
  const selected = distinct.selected;
  // One call resolves one download. Several in one call would each need their
  // own claim, outcome, and reconciliation beside the others', and a refusal
  // of one would have to be weighed against the rest; that is not this
  // change's to define, so the selection is refused whole.
  if (selected.filter(({ resolved }) => resolved.ok).length > 1) {
    return {
      blocked: toolError(
        "invalid_input",
        application,
        "this selection names more than one tracked queue item; resolve one Lidarr download per call",
      ),
    };
  }

  let snapshot: QueueSnapshot = { status: "complete", rows: [] };
  if (selected.some((entry) => entry.resolved.ok)) {
    try {
      const read = queueSnapshotReader(invocation.adapter.client, application);
      // Refresh before the final queue read. Waiting for command checks
      // after it could leave us acting on a different download or extent.
      if (
        invocation.mode === "apply" &&
        (intent.intent === "blocklist_and_remove" ||
          intent.intent === "remove_from_client_and_delete_data")
      ) {
        const { clock, downloadClaims: claims } = invocation.state;
        const { shared, blockedBy } = sourceBarriers(application, "replace");
        // No command read can clear an unanswered import. Still validate
        // the row and check the actual reservations again at dispatch.
        if (sourceConflict(claims, [blockedBy])?.recoverable !== false) {
          await refreshPending({ claims, clock }, invocation.adapter, undefined, blockedBy);
        }
        // A previous deletion with a direct reply can release its slot
        // on this very snapshot, even if the application is at capacity.
        await refreshPending({ claims, clock }, invocation.adapter, read, shared);
      }
      snapshot = await read();
    } catch (error) {
      return { blocked: toolErrorForRoute(error, application) };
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

  const withId = new Map<number, QueueSnapshotRow[]>();
  const ofDownload = new Map<string, number>();
  for (const row of snapshot.rows) {
    withId.set(row.queueItemId, [...(withId.get(row.queueItemId) ?? []), row]);
    const identity = row.downloadIdentity;
    if (identity !== undefined) {
      ofDownload.set(identity, (ofDownload.get(identity) ?? 0) + 1);
    }
  }

  const refuse = (reference: string, code: "conflict" | "stale_reference", message: string) => ({
    status: "error" as const,
    reference,
    error: toolError(code, application, message),
  });

  return {
    items: selected.map(({ reference, resolved }): ItemValidation => {
      if (!resolved.ok) {
        return { status: "error", reference, error: resolved.error };
      }
      const rows = withId.get(resolved.value.queueItemId) ?? [];
      // A queue id is a hash, so two rows can carry one; which of them a
      // request for that id acts on is not established.
      if (rows.length > 1) {
        return refuse(
          reference,
          "conflict",
          "more than one queue item carries this queue item's id, so which one resolving it acts on is not established; nothing was sent",
        );
      }
      const row = rows[0];
      // Only the row acted on has its associations read and checked.
      let mediaId: number | undefined;
      try {
        mediaId = row?.mediaId();
      } catch (error) {
        return { status: "error", reference, error: toolErrorForThrown(error, application) };
      }
      if (
        row === undefined ||
        mediaId !== resolved.value.mediaId ||
        // A row that now names no download is the conflict below, not this.
        (row.downloadIdentity !== undefined &&
          queueDownloadCheck(row.downloadIdentity) !== resolved.value.downloadCheck)
      ) {
        return refuse(
          reference,
          "stale_reference",
          row === undefined
            ? "that queue item is no longer in this instance's queue"
            : "that queue item now names another record or download than its reference does",
        );
      }
      const identity = row.downloadIdentity;
      if (identity === undefined) {
        return refuse(
          reference,
          "conflict",
          "the download this queue item belongs to could not be identified, so what resolving it acts on is not established",
        );
      }
      // Only the row acted on has its state read and checked.
      let current: QueueItem;
      try {
        current = row.item();
      } catch (error) {
        return { status: "error", reference, error: toolErrorForThrown(error, application) };
      }
      const compiled = compileItem(application, version, intent, reference, current);
      // What the row's own state refuses has to clear first, so it is said first.
      // The version gate, the compiler's last check, comes after the extent.
      const stateAllows =
        compiled.status === "ok" || compiled.error.code === "unsupported_capability";
      if (stateAllows && (ofDownload.get(identity) ?? 0) > 1) {
        // Routing to manual import has a supported next step of its own.
        const routed = intent.intent === "route_to_manual_import";
        const error = createToolError({
          code: "conflict",
          message: `${application}: ${
            routed
              ? "this download spans several queue items (albums or artists); inspect it with arr_import_inspect using the same queue reference"
              : "this download spans several queue items (albums or artists); resolve it in Lidarr directly"
          }`,
          application,
          remediation: routed
            ? "Inspect this download with arr_import_inspect, source queue_item, using the same queue reference."
            : "Someone has to resolve this download in Lidarr itself.",
        });
        return { status: "error", reference, error: { ...error, recoverable: routed } };
      }
      return compiled.status === "ok" && compiled.transition.action.kind === "upstream"
        ? { ...compiled, download: [current] }
        : compiled;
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
    // Where the application acts on whole downloads, the row is found in one
    // read of the whole queue, shared by the selection: a queue id is a hash,
    // so only that read can show no other row — filed under another artist,
    // which a scoped read would miss — carries the same one, and a row naming
    // no record no scoped read can find at all. A read that did not hold the
    // whole queue shows neither.
    if (profile.downloadScope.kind === "download") {
      const read = await snapshot();
      if (read.status !== "complete") {
        return {
          status: "error",
          reference,
          error: toolError(
            "conflict",
            application,
            "the queue did not answer whole within this server's queue scan bound, so whether this queue item is still queued, and its id its own, is not established; nothing was sent",
          ),
        };
      }
      const rows = read.rows.filter((row) => row.queueItemId === resolved.value.queueItemId);
      if (rows.length > 1) {
        return {
          status: "error",
          reference,
          error: toolError(
            "conflict",
            application,
            "more than one queue item carries this queue item's id, so which one resolving it acts on is not established; nothing was sent",
          ),
        };
      }
      // Filed under another record than the reference names is a row that
      // moved, as the scoped read this replaces would have found it gone.
      current = rows.find((row) => row.mediaId() === resolved.value.mediaId)?.item();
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
    return { status: "error", reference, error: toolErrorForRoute(error, application) };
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
  const intent = { ...parsed.data, items: [...new Set(parsed.data.items)] };
  const repeats = parsed.data.items.length - intent.items.length;
  const repeated =
    repeats === 0
      ? []
      : [
          `${String(repeats)} repeated queue reference(s) were named once each; an item is not resolved twice by naming it twice`,
        ];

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
    return blocked(toolErrorForUpstreamFailure(capability.failure, application, "server_composed"));
  }

  const profile = profileFor(application);
  // A tracked download, where the application acts on whole downloads, is read
  // whole; every other row is read on its own.
  let scoped: { items: readonly ItemValidation[] } | { blocked: ToolError };
  if (
    profile.downloadScope.kind === "download" &&
    queueIntentItemKind(intent.intent) === "tracked_download"
  ) {
    scoped = await readFromQueue(invocation, application, capability.version, intent);
  } else {
    // Where the application acts on whole downloads, a selection is held to
    // the same rule here too; Sonarr and Radarr keep the selection as given.
    const distinct =
      profile.downloadScope.kind === "download"
        ? distinctReferences(invocation, application, intent)
        : { selected: intent.items.map((reference) => ({ reference })) };
    if ("blocked" in distinct) {
      return blocked(distinct.blocked);
    }
    const references = distinct.selected.map(({ reference }) => reference);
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

  const context: QueueResolveContext = {
    kind: contextKind,
    intent: intent.intent,
    application,
    items,
    ...disclosureOf(application, intent.intent, replacementSearch, items),
    repeated,
    ...("replacementSearch" in intent ? { replacementSearch: intent.replacementSearch } : {}),
    baselines: new Map(),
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

/** What resolving the usable ones of these items does, and what to know of it. */
function disclosureOf(
  application: MediaApplication,
  intent: QueueResolveIntent,
  replacementSearch: ReplacementSearch | undefined,
  items: readonly ItemValidation[],
): Pick<QueueResolveContext, "effects" | "warnings"> {
  const compiled = items.filter(
    (item): item is { status: "ok" } & ValidatedItem => item.status === "ok",
  );
  return {
    // Every selected row compiles the same intent, so the effects are the
    // intent's rather than each row's; the count of rows they apply to is said
    // separately instead of repeating one sentence per item. What each row's
    // whole download covers is the row's own, and follows.
    effects: [
      ...(compiled[0]?.transition.effects ?? []),
      ...compiled.flatMap((item) =>
        item.download === undefined
          ? []
          : downloadEffects(application, intent, replacementSearch, item.download),
      ),
    ],
    warnings: [
      ...(compiled.length === 0
        ? []
        : [`${String(compiled.length)} queue item(s) will be resolved, each independently`]),
      ...(compiled[0]?.transition.warnings ?? []),
    ],
  };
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
  /** The error of an item still in progress in another call, which this one left alone. */
  readonly inFlight?: ToolError | undefined;
  /** Whether this call started any item's request, refused or not. */
  readonly sent: boolean;
}

/**
 * Sends one transition and reports that row's own outcome.
 *
 * A routed manual import sends nothing at all and is still a success: it is a
 * transition whose whole effect is to answer where to look next. That is why it
 * is reported `ok` with a note.
 */
async function sendTransition(
  invocation: OperationInvocation,
  item: ValidatedItem,
  write: DownloadWrite,
): Promise<{ error?: ToolError; warnings: readonly string[]; started: boolean }> {
  const { client } = invocation.adapter;
  const { transition } = item;
  const action = transition.action;
  if (action.kind === "inspect") {
    return { warnings: [manualImportNote], started: false };
  }

  const { clock, downloadClaims: claims, downloadWrites } = invocation.state;
  const { application } = transition;
  let owner: string | undefined;
  if (item.download !== undefined && action.query.removeFromClient === true) {
    const reservation =
      item.downloadIdentity === undefined
        ? undefined
        : reserveQueueRemoval(
            claims,
            application,
            item.observed.queueItemId,
            item.downloadIdentity,
          );
    if (!reservation?.ok) {
      return {
        error: {
          ...toolError(
            "conflict",
            application,
            "the download source could not be reserved, so nothing was sent",
          ),
          ...reservation?.error,
        },
        warnings: [],
        started: false,
      };
    }
    owner = reservation.owner;
  }

  const attemptedAt = clock.now();
  downloadWrites.record(write);
  try {
    if (action.method === "DELETE") {
      await client.delete(action.path, action.query);
    } else {
      // The grab route binds its identifier from the path and reads no body;
      // the empty object is what the client's `post` requires to send one.
      await client.post(action.path, {}, action.query);
    }
    if (owner !== undefined) claims.release(owner);
    return { warnings: [], started: true };
  } catch (error) {
    const failure = toolErrorForThrown(error, application);
    if (toolErrorProvesNoEffect(failure.code)) {
      downloadWrites.takeBack(write);
    }
    if (owner !== undefined) {
      const replied = hasReplacementReply(error);
      // A 404 remains a stale reference for the receipt. As in media_fix,
      // wait for both identities to disappear before releasing its source.
      if (replied || !toolErrorProvesNoEffect(failure.code)) {
        claims.markPending(owner, {
          application,
          action: "replace",
          kind: "album",
          queueItemId: item.observed.queueItemId,
          mediaId: item.observed.mediaId,
          attemptedAt,
          albumReplyAt: replied ? clock.elapsedMs() : undefined,
          unitIds: [],
        });
        if (!replied) {
          return {
            error: { ...failure, ...unansweredReplacement },
            warnings: [unansweredReplacement.remediation],
            started: true,
          };
        }
      } else {
        claims.release(owner);
      }
    }
    return { error: failure, warnings: [], started: true };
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
  let unresolved: ToolError | undefined;
  let inFlight: ToolError | undefined;
  let started = false;
  const { applies, downloadWrites } = invocation.state;
  const replay = (reference: string, record: ApplyRecord) => {
    const replayed = replayedItemOutcome(reference, record);
    if (record.state === "applying") {
      inFlight ??= replayed.unresolved;
    } else {
      unresolved ??= replayed.unresolved;
    }
    outcomes.push(replayed.outcome);
  };

  for (const item of context.items) {
    const claim = perItemClaim(invocation, context, item);
    if (item.status === "error") {
      // An item an earlier call resolved can no longer be read, and its
      // receipt says more than that.
      const earlier = claim === undefined ? undefined : applies.find(claim);
      if (earlier !== undefined && earlier.state !== "failed") {
        replay(item.reference, earlier);
      } else {
        outcomes.push(itemOutcome(item.reference, item.error, []));
      }
      continue;
    }

    let record: string | undefined;
    if (claim !== undefined) {
      const attempt = applies.begin(claim);
      if (attempt.status === "replayed") {
        // This exact single-item mutation already has a receipt, so nothing is
        // sent for it again and its recorded outcome is repeated. Which outcome
        // that is decides the whole call: a receipt that is not terminal is not
        // a success, and a selection carrying one must not close.
        replay(item.reference, attempt.record);
        continue;
      }
      record = attempt.record.reference;
    }

    // The write does not depend on this read: without it, a lost answer only
    // has less to be settled from. It is not made where another write to the
    // download already rules that out.
    const write: DownloadWrite = {
      application: context.application,
      mediaId: item.observed.mediaId,
      downloadIdentity: item.downloadIdentity,
    };
    const prior = downloadWrites.isOnly(write)
      ? await readConfirmingHistory(
          invocation.adapter.client,
          context.application,
          context.intent,
          write,
        )
      : undefined;
    if (prior !== undefined) {
      context.baselines.set(item.reference, {
        recordIds: new Set(prior.map((event) => event.historyRecordId)),
        isOnlyWrite: () => downloadWrites.isOnly(write),
      });
    }

    const sent = await sendTransition(invocation, item, write);
    started ||= sent.started;

    // A failure the instance demonstrably refused is that item's error and
    // nothing more. One that does not prove the request was ignored leaves the
    // outcome unknown — and that is the case worth asking upstream about, right
    // now, while this call still holds the state the mutation was compiled
    // against.
    if (sent.error !== undefined && !toolErrorProvesNoEffect(sent.error.code)) {
      const settled = await reconcileLostItem(invocation, context, item, sent.error, sent.warnings);
      if (settled.unresolved !== undefined && unresolved === undefined) {
        unresolved = settled.unresolved;
      }
      if (record !== undefined) {
        applies.settle(record, settled.settlement);
      }
      outcomes.push(settled.outcome);
      continue;
    }

    const outcome = itemOutcome(item.reference, sent.error, sent.warnings);
    if (record !== undefined) {
      applies.settle(record, settlementForItem(sent.error, outcome));
    }
    outcomes.push(outcome);
  }

  return { outcomes, unresolved, inFlight, sent: started };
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
  warnings: readonly string[],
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
    reconciliationTarget(context, item),
    queueSnapshotReader(invocation.adapter.client, context.application),
  );

  if (verdict === "succeeded") {
    const outcome = itemOutcome(item.reference, undefined, [
      "the answer to this request was lost, and upstream state confirms it was applied",
      // Queue absence establishes the receipt, but a late client deletion
      // can still race an import even after the queue entry has gone.
      ...warnings,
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
  const error = withUnknownOutcomeAdvice(lost, "arr_queue_resolve", context.intent);
  const outcome = itemOutcome(item.reference, error, [
    "the answer to this request was lost and upstream state could not establish what it did",
  ]);
  return {
    outcome,
    settlement: { status: "outcome_unknown", error, items: [outcome] },
    unresolved: error,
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
  item: ItemValidation,
): BeginApplyInput | undefined {
  // Decided from the intent, not from how many items happen to be sending, and
  // so for an item that failed validation too. A route performs no request, so
  // it is categorically not a claiming operation and a record for it would
  // stand for a mutation that never existed.
  if (context.intent === "route_to_manual_import") {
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

/**
 * What a repeated item is told, by what is known of the mutation it repeats.
 *
 * A receipt can keep it past the end of the other call, so it says what was so
 * when this one ran.
 */
function replayedNote(state: ApplyRecord["state"]): string {
  switch (state) {
    case "succeeded":
      return "this item was already applied by this server; its existing receipt is repeated and nothing was sent again";
    case "applying":
      return "this item was still in progress in another call when this call ran, so its outcome was not known yet; this call sent nothing for it";
    default:
      return "the outcome of this exact item is not known; its existing receipt is repeated and nothing was sent again";
  }
}

/** Whether a failed outcome repeats an earlier receipt rather than an answer to this call. */
function isReplayed(outcome: ItemOutcome): boolean {
  return (["applying", "outcome_unknown"] as const).some((state) =>
    outcome.warnings.includes(replayedNote(state)),
  );
}

/** Whether an outcome was answered from a receipt, with nothing sent by this call. */
function isReceiptAnswer(outcome: ItemOutcome): boolean {
  return outcome.warnings.includes(replayedNote("succeeded")) || isReplayed(outcome);
}

/** Whether an outcome is a failure that shows the item was not acted on. */
function isRefused(outcome: ItemOutcome): boolean {
  return outcome.error !== undefined && toolErrorProvesNoEffect(outcome.error.code);
}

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
 *   established either, so it is no success. It holds the call open only beside
 *   an item that succeeded: a call whose items all failed settles `failed`, so
 *   that a repeat reads this receipt again once the other attempt has ended.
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
  const replayWarnings = [...(retained?.warnings ?? []), replayedNote(record.state)];

  if (record.state === "succeeded") {
    return { outcome: itemOutcome(reference, undefined, replayWarnings) };
  }

  const error =
    retained?.error ??
    record.error ??
    createToolError({
      code: "conflict",
      message: `${record.application}: another apply of this exact queue item was still in progress when this call ran; nothing was sent for it`,
      application: record.application,
      // Named alone, the item reaches the other call's receipt whatever this
      // one settles as.
      remediation:
        "This call sent nothing for this item, and the outcome of the other call was not known yet when it ran. Once that other call has finished, resolve this item alone: that reports what is known of the other call, or sends the item if that call is known to have had no effect.",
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

/** The warning about selected items that failed validation, if any did. */
function unresolvableWarnings(count: number): readonly string[] {
  return count === 0
    ? []
    : [`${String(count)} selected queue item(s) cannot be resolved; see the per-item outcomes`];
}

/** Added where the call that settled `failed` applied a plan, which names every item. */
const newPlanRemediation = "That needs a new plan, since this call applied one.";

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
        warnings: [
          ...unresolvableWarnings(context.items.length - compiled),
          ...context.repeated,
          ...context.warnings,
        ],
      },
      items: context.items.map((item) =>
        item.status === "error"
          ? itemOutcome(item.reference, item.error, [])
          : itemOutcome(
              item.reference,
              undefined,
              item.transition.action.kind === "inspect" ? [manualImportNote] : [],
            ),
      ),
    };
  }

  const applied = await applyItems(invocation, context);
  const { inFlight } = applied;
  // An item that failed validation may still have been answered from its receipt.
  const failed = context.items.filter(
    (item, index) => item.status === "error" && applied.outcomes[index]?.error === item.error,
  ).length;
  // No answer was lost, and every item failed, or some did and this call sent
  // nothing, so nothing happened that this call has to keep. It then settles
  // `failed`, the one state that lets the same call run again: it tries a failed
  // item again, and answers one an earlier call resolved, or one still in
  // progress in another call, from its own receipt, so neither is sent twice.
  // Which failure is reported does not decide this, as the code of one whose
  // read timed out would not show that nothing happened.
  const succeeded = applied.outcomes.some((item) => item.status === "ok");
  const failure =
    applied.unresolved === undefined && (!succeeded || (!applied.sent && inFlight === undefined))
      ? (inFlight ?? applied.outcomes.find((item) => item.error !== undefined)?.error)
      : undefined;
  // A repeat of the same input can meet an expired reference or a stale plan. A
  // direct call of one item keeps that item's own hint.
  const alone =
    failure === undefined || (context.items.length === 1 && invocation.plan === undefined);
  const unattempted = alone
    ? failure
    : {
        ...failure,
        remediation: [
          failure.remediation,
          toolErrorPolicy("partial_failure").remediation,
          ...(invocation.plan === undefined ? [] : [newPlanRemediation]),
        ].join(" "),
      };
  const outcomeUnknown =
    applied.unresolved ??
    (inFlight === undefined || unattempted !== undefined
      ? undefined
      : { ...inFlight, remediation: `${inFlight.remediation} ${repeatSendsNothing}` });
  // An item that was refused, or answered from a receipt, is none of what this
  // call did.
  const disclosed = disclosureOf(
    context.application,
    context.intent,
    context.replacementSearch,
    context.items.filter((_, index) => {
      const outcome = applied.outcomes[index];
      return outcome !== undefined && !isReceiptAnswer(outcome) && !isRefused(outcome);
    }),
  );

  return {
    status: "ok",
    items: applied.outcomes,
    // A call that settles `failed` lists none.
    effects: unattempted === undefined ? disclosed.effects : [],
    // The rest says what follows, and nothing does where nothing was resolved.
    warnings: [...unresolvableWarnings(failed), ...context.repeated, ...disclosed.warnings],
    ...(outcomeUnknown === undefined ? {} : { outcomeUnknown }),
    ...(unattempted === undefined ? {} : { unattempted }),
  };
};

/* -------------------------------------------------------------------------- */
/* Reconciliation                                                              */
/* -------------------------------------------------------------------------- */

/** What a later history read is compared with to confirm one row's request. */
interface WriteBaseline {
  /**
   * Every history record that was there before the request was sent, whatever
   * it said: one unreadable then and readable now is still not new.
   */
  readonly recordIds: ReadonlySet<number>;
  /** Whether, by now, this server has sent the download no other write. */
  readonly isOnlyWrite: () => boolean;
}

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
  /** Absent where the history was not read, and then no event confirms the request. */
  readonly baseline?: WriteBaseline | undefined;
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
 * Reads the queue row a target names, or says the read itself failed.
 *
 * `absent` is the answer a verdict is decided from, because every queue
 * transition that sends anything asks for the row to leave the queue. It is not
 * by itself proof that *this* request removed it — {@link reconcileTarget}
 * reasons about what absence does and does not establish, and this function
 * only reports what it read. A row the answer cannot be shown not to hold is
 * `unreadable` rather than absent.
 */
async function readTargetRow(
  options: QueueReconciliationOptions,
  target: QueueReconciliationTarget,
): Promise<
  { status: "present"; item: QueueItem } | { status: "absent" } | { status: "unreadable" }
> {
  try {
    const row = await readQueueRow(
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
    switch (row.status) {
      case "found":
        return { status: "present", item: row.item };
      case "absent":
        return { status: "absent" };
      case "incomplete":
        return { status: "unreadable" };
    }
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
  const identity = target.downloadIdentity;
  const held = read.rows.find(
    (row) =>
      row.queueItemId === target.queueItemId ||
      (identity !== undefined && row.downloadIdentity === identity),
  );
  if (held === undefined) {
    return { status: "absent" };
  }
  try {
    return { status: "present", item: held.item() };
  } catch {
    return { status: "unreadable" };
  }
}

/**
 * The history events that confirm one intent, where it leaves one of its own.
 *
 * `remove_from_client_and_delete_data` asks for neither a blocklist entry nor
 * an ignore, so a failure or ignore event for the download is not its own. A
 * category change, a pending removal, and a pending blocklisting leave no
 * record this server can attribute to the download either.
 *
 * Neither does a forced grab. A pending release has not been sent to a download
 * client yet, so its row names no download, while the grabbed event names the
 * one the grab created: nothing ties the two, and another grab's event could
 * pass for it. Only the row leaving the queue settles it.
 */
const confirmingEvents: Partial<Record<QueueResolveIntent, readonly HistoryEventType[]>> = {
  ignore_tracking: ["download_ignored"],
  blocklist_and_remove: ["download_failed"],
};

/**
 * The history an event confirming one row's request would be recorded in, or
 * `undefined` where no event could confirm it or the read failed.
 *
 * Attribution is the whole difficulty, and the download identity is what
 * supplies it. A history event for the same series proves nothing: series have
 * many downloads and histories are long, so a record from last week would read
 * as evidence for a mutation sent a minute ago. The identity is the salted
 * digest of the download-client identifier — the same correlation the bounded
 * diagnosis already joins on — so an event carrying it is an event about the
 * download this row stands for and no other.
 *
 * The read is the media record's own whole history, before the request and
 * after it alike, so an event the first read did not hold is a new one; the
 * identity decides, and the scope only decides how much is read. An application
 * that acts on whole downloads settles from its queue alone and is never asked.
 */
async function readConfirmingHistory(
  client: UpstreamClient,
  application: MediaApplication,
  intent: QueueResolveIntent,
  row: Pick<QueueReconciliationTarget, "mediaId" | "downloadIdentity">,
): Promise<readonly DownloadEvent[] | undefined> {
  const profile = profileFor(application);
  const { mediaId, downloadIdentity } = row;
  if (
    profile.downloadScope.kind === "download" ||
    confirmingEvents[intent] === undefined ||
    mediaId === undefined ||
    downloadIdentity === undefined
  ) {
    return undefined;
  }

  try {
    return await readWholeHistory(client, profile, mediaId);
  } catch {
    return undefined;
  }
}

/**
 * Corroborates an ambiguous row against the records a transition leaves behind.
 *
 * Reached only when the row is still in the queue but no longer in the state the
 * mutation was compiled against — so something happened, and the question is
 * whether this mutation did it.
 *
 * Only an event that was not there before the request was sent counts: a
 * download can carry an older one of the same type. And only where this server
 * sent the download no other write, whose event it could be; that is asked
 * after the history read, so a write that started meanwhile counts too.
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
  const { baseline } = target;
  const events = confirmingEvents[options.intent];
  if (baseline === undefined || events === undefined) {
    return "indeterminate";
  }
  const history = await readConfirmingHistory(
    options.client,
    options.application,
    options.intent,
    target,
  );
  const confirmed = history?.some(
    (event) =>
      !baseline.recordIds.has(event.historyRecordId) &&
      event.downloadIdentity === target.downloadIdentity &&
      events.includes(event.eventType),
  );
  return confirmed && baseline.isOnlyWrite() ? "succeeded" : "indeterminate";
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
  // Where the application acts on whole downloads, every row — a tracked one,
  // with the rest of its download, and a pending release alike — is read from
  // one read of the whole queue: a scoped read can miss a row it does not
  // reach, and a miss there is not the row gone. Any other application's row
  // is read on its own, as it always was.
  const wholeQueue = profileFor(options.application).downloadScope.kind === "download";
  const wholeDownload = wholeQueue && target.downloadIdentity !== undefined;
  const row = wholeQueue
    ? await readFromSnapshot(snapshot, target)
    : await readTargetRow(options, target);
  if (row.status === "unreadable") {
    return "indeterminate";
  }
  if (row.status === "absent") {
    return "succeeded";
  }
  // The row itself, or a row of its download queued again since, says the
  // download was not seen resolved, and nothing here can say it was not.
  if (wholeDownload) {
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
    // A row the instance refused — or this server refused before sending — has
    // no lost outcome: its refusal stands, whatever the queue has since
    // become, and a later read finding the row gone must not rewrite it as a
    // success. A row replayed from a receipt is not such a refusal, even when
    // it reads as a conflict: its own request may still be in flight.
    //
    // Only where the application acts on whole downloads: Sonarr and Radarr
    // weigh every row they targeted, as they always have.
    const filtered = profileFor(options.application).downloadScope.kind === "download";
    const refused = new Set(
      (filtered ? (record.items ?? []) : []).flatMap((outcome) =>
        outcome.error !== undefined &&
        toolErrorProvesNoEffect(outcome.error.code) &&
        !isReplayed(outcome)
          ? [outcome.reference]
          : [],
      ),
    );
    // A row whose request was answered as applied has no lost outcome either:
    // it is a success as answered, counted toward the call's verdict and kept
    // as it was reported, never read again — a release queued since under the
    // same id says nothing about the request that removed the last one.
    const acknowledged = new Set(
      (filtered ? (record.items ?? []) : []).flatMap((outcome) =>
        outcome.status === "ok" ? [outcome.reference] : [],
      ),
    );
    const targets = options.targets.filter(
      (target) => !refused.has(target.reference) && !acknowledged.has(target.reference),
    );
    if (targets.length === 0) {
      return { status: "indeterminate" };
    }

    const snapshot = queueSnapshotReader(options.client, options.application);
    const verdicts: TargetVerdict[] = options.targets
      .filter((target) => acknowledged.has(target.reference))
      .map(() => "succeeded");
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
    .map((item) => reconciliationTarget(validated, item));
}

function reconciliationTarget(
  context: QueueResolveContext,
  item: ValidatedItem,
): QueueReconciliationTarget {
  return {
    reference: item.reference,
    queueItemId: item.observed.queueItemId,
    mediaId: item.observed.mediaId,
    observedStatus: item.observed.status,
    observedTrackedState: item.observed.trackedState,
    downloadIdentity: item.downloadIdentity,
    baseline: context.baselines.get(item.reference),
  };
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
