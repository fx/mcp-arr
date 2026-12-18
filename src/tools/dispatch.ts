import type { AdapterRegistry, ApplicationCapability } from "../adapters/registry.js";
import { type ApplicationId, applicationIds } from "../applications.js";
import { defaultUpstreamTimeoutMs } from "../http/client.js";
import type { ApplyRecord, ApplySettlement, BeginApplyInput } from "../state/apply-records.js";
import {
  compareReadSet,
  fingerprintReadSet,
  type PlanRecord,
  type ReadSetFingerprint,
  type ReadSetObservation,
} from "../state/plans.js";
import { type ReferenceStore, referenceKindForToken } from "../state/references.js";
import type { UnsettledEntry } from "../state/title-locks.js";
import type { WorkflowState } from "../state/workflow.js";
import {
  createToolError,
  type ToolError,
  toolErrorForReferenceFailure,
  toolErrorForThrown,
  toolErrorForUpstreamFailure,
  toolErrorProvesNoEffect,
} from "./errors.js";
import type { ToolName } from "./names.js";
import {
  checkOperationSupport,
  type OperationDefinition,
  type OperationInvocation,
  type OperationMode,
  type OperationRegistry,
  type UnsettledWrite,
} from "./operations.js";
import {
  type ApplicationOutcome,
  applicationOutcome,
  buildToolResult,
  type Effect,
  type ItemOutcome,
  type MutationDetail,
  maxMutationApplications,
  type Receipt,
  type ToolResult,
} from "./results.js";
import { isReferenceProperty, type ReferenceKind } from "./schemas/common.js";

/**
 * Everything a tool handler is allowed to reach. All three dependencies are
 * injected so tool behavior is testable without a network, without the
 * module-level operation inventory, and without waiting for a reference to
 * expire in real time.
 */
export interface ToolContext {
  readonly registry: AdapterRegistry;
  readonly operations: OperationRegistry;
  readonly state: WorkflowState;
}

export interface DispatchRequest {
  readonly tool: ToolName;
  /** The already-validated public discriminator value, if the tool has one. */
  readonly variant: string | undefined;
  /**
   * The caller's application filter. When absent the operation's own declared
   * applications are targeted, narrowed further by any opaque reference the
   * input carried, since such a reference already names one application.
   */
  readonly applications: readonly ApplicationId[] | undefined;
  readonly mode: OperationMode;
  /**
   * Set when the caller applied a recorded plan instead of restating the
   * intent. The intent then lives in the plan record rather than in the input,
   * so dispatch cannot derive a variant from the arguments alone.
   */
  readonly planReference: string | undefined;
  readonly input: unknown;
}

/**
 * Resolves one application's capability without probing anything unnecessary:
 * an application with no adapter was never configured, so no request is sent
 * and no placeholder credential is required to say so.
 */
export async function capabilityFor(
  context: ToolContext,
  application: ApplicationId,
): Promise<ApplicationCapability> {
  const adapter = context.registry.adapter(application);
  if (adapter === undefined) {
    return { application, status: "unconfigured" };
  }
  return adapter.probe();
}

function describeUnsupported(
  application: ApplicationId,
  tool: ToolName,
  requiredVersion: string | undefined,
): string {
  return requiredVersion === undefined
    ? `${application}: this ${tool} variant is not available on this application`
    : `${application}: this ${tool} variant requires version ${requiredVersion} or newer`;
}

function unsupportedOutcome(
  application: ApplicationId,
  tool: ToolName,
  requiredVersion: string | undefined,
): ApplicationOutcome<unknown> {
  return applicationOutcome({
    application,
    status: "unsupported",
    error: createToolError({
      code: "unsupported_capability",
      message: describeUnsupported(application, tool, requiredVersion),
      application,
    }),
  });
}

function unconfiguredOutcome(application: ApplicationId): ApplicationOutcome<unknown> {
  return applicationOutcome({
    application,
    status: "unconfigured",
    error: createToolError({
      code: "unconfigured_application",
      message: `${application}: no instance is configured`,
      application,
    }),
  });
}

function errorOutcome(
  application: ApplicationId,
  error: ToolError,
  items?: readonly ItemOutcome[] | undefined,
): ApplicationOutcome<unknown> {
  return applicationOutcome({ application, status: "error", error, items });
}

function errorResult(error: ToolError): ToolResult<unknown> {
  return buildToolResult({ errors: [error] });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CollectedReference {
  readonly token: string;
  readonly kind: ReferenceKind;
}

/**
 * Collects the opaque references an already-validated input carried.
 *
 * Two filters have to agree before a value is treated as a reference. The
 * property must be one the schemas declare as reference-bearing, so
 * caller-authored free text — a Prowlarr search term, a media title — is never
 * resolved; and the value must carry a prefix this server mints, so a property
 * one tool declares as reference-bearing is passed over rather than rejected
 * where another tool gives the same name a different meaning. Neither filter is
 * redundant: `referenceProperties` is a list a schema change can add to, and
 * the second filter is what keeps that from turning an ordinary string into a
 * lookup. Anything that satisfies neither is the schema's business, and the
 * schema already validated it.
 */
function collectReferences(input: unknown): readonly CollectedReference[] {
  const found: CollectedReference[] = [];

  const visit = (value: unknown, referenceBearing: boolean): void => {
    if (typeof value === "string") {
      const kind = referenceBearing ? referenceKindForToken(value) : undefined;
      if (kind !== undefined) {
        found.push({ token: value, kind });
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item, referenceBearing);
      }
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    for (const [name, property] of Object.entries(value)) {
      visit(property, isReferenceProperty(name));
    }
  };

  visit(input, false);
  return found;
}

interface ReferenceBinding {
  /** The one application every resolved reference agreed on, if there was one. */
  readonly application: ApplicationId | undefined;
}

type ReferenceCheck =
  | { readonly ok: true; readonly binding: ReferenceBinding }
  | { readonly ok: false; readonly error: ToolError };

/**
 * Resolves every reference an input carried, before an application is selected.
 *
 * This is the single place a wrong-kind, forged, expired, or previous-lifetime
 * reference is rejected, and it runs before any adapter is probed — which is
 * what makes "no upstream request is sent" a property of the dispatcher rather
 * than a promise each handler has to keep. Resolution also narrows the target:
 * a reference names its application, so a tool whose operation is declared for
 * all three never fans out across instances the caller did not mean.
 */
function checkReferences(references: ReferenceStore, input: unknown): ReferenceCheck {
  const applications = new Set<ApplicationId>();

  for (const { token, kind } of collectReferences(input)) {
    const resolution = references.resolve(token, kind);
    if (!resolution.ok) {
      return { ok: false, error: toolErrorForReferenceFailure(resolution.reason, kind) };
    }
    for (const application of resolution.entry.applications) {
      applications.add(application);
    }
  }

  if (applications.size > 1) {
    return {
      ok: false,
      error: createToolError({
        code: "invalid_input",
        message: "the supplied references belong to more than one application",
      }),
    };
  }
  return { ok: true, binding: { application: [...applications][0] } };
}

/**
 * Selects the applications to target, in the canonical application order and
 * without duplicates, so a caller cannot make one instance run the same
 * mutation twice by naming it twice. A reference binding wins over the caller's
 * filter, because the reference is the thing that actually names an instance.
 */
function selectApplications(
  requested: readonly ApplicationId[] | undefined,
  operation: OperationDefinition,
  bound: ApplicationId | undefined,
): readonly ApplicationId[] {
  if (bound !== undefined) {
    return [bound];
  }
  // An empty filter is treated as no filter. The published schema requires at
  // least one entry, so this can only arrive from an internal caller, and
  // answering it with an empty successful envelope would report that nothing
  // failed while nothing ran either.
  const wanted = new Set<ApplicationId>(
    requested === undefined || requested.length === 0 ? operation.applications : requested,
  );
  return applicationIds.filter((application) => wanted.has(application));
}

/**
 * How one application's run contributed to the envelope.
 *
 * Plan references, job references, and receipts are collected here rather than
 * written straight into the outcome because the published mutation envelope
 * carries them once per call, not once per application.
 */
interface OperationRun {
  readonly outcome: ApplicationOutcome<unknown>;
  readonly requestedEffects: readonly Effect[];
  readonly predictedEffects: readonly Effect[];
  /** The fingerprints a plan recorded, disclosed so a caller can see them. */
  readonly readSet?: readonly ReadSetFingerprint[];
  readonly plan?: string;
  readonly job?: string;
  readonly receipt?: Receipt;
  /** How the write a receipt left `outcome_unknown` can be settled later. */
  readonly unsettled?: UnsettledWrite;
}

/**
 * Decides how a failed mutation settles its receipt.
 *
 * Only a failure that proves the application did not act settles as `failed`,
 * because that is the one state a later attempt is allowed to reuse. Everything
 * else — a timeout, an unreachable instance, an answer this server could not
 * make sense of — leaves the outcome unknown, so a lost or unreadable reply is
 * never mistaken for a refusal and re-sent.
 */
function settlementFor(error: ToolError): ApplySettlement {
  return toolErrorProvesNoEffect(error.code)
    ? { status: "failed", error }
    : { status: "outcome_unknown", error };
}

async function readPreconditions(
  operation: OperationDefinition,
  invocation: OperationInvocation,
): Promise<
  | {
      readonly ok: true;
      readonly observations: readonly ReadSetObservation[];
      readonly warnings: readonly string[];
      /** The reader's own resolved state, handed to the handler unchanged. */
      readonly validated: unknown;
      /** The claims the reader's decision rests on. */
      readonly claims: readonly string[];
    }
  | { readonly ok: false; readonly error: ToolError }
> {
  if (operation.readPreconditions === undefined) {
    return { ok: true, observations: [], warnings: [], validated: undefined, claims: [] };
  }

  let read: Awaited<ReturnType<typeof operation.readPreconditions>>;
  try {
    read = await operation.readPreconditions(invocation);
  } catch (error) {
    return { ok: false, error: toolErrorForThrown(error, invocation.application) };
  }

  if (read.status === "blocked") {
    return { ok: false, error: read.error };
  }
  return {
    ok: true,
    observations: read.observations,
    warnings: read.warnings ?? [],
    validated: read.validated,
    claims: read.claims ?? [],
  };
}

interface RunOptions {
  readonly context: ToolContext;
  readonly request: DispatchRequest;
  readonly operation: OperationDefinition;
  readonly application: ApplicationId;
  /** The effective intent: the caller's input, or a recorded plan's intent. */
  readonly input: unknown;
  readonly plan: PlanRecord | undefined;
}

async function invokeHandler(
  operation: OperationDefinition,
  invocation: OperationInvocation,
): Promise<Awaited<ReturnType<OperationDefinition["handler"]>>> {
  try {
    return await operation.handler(invocation);
  } catch (error) {
    return { status: "error", error: toolErrorForThrown(error, invocation.application) };
  }
}

function runFor(
  outcome: ApplicationOutcome<unknown>,
  extra: Omit<OperationRun, "outcome"> = { requestedEffects: [], predictedEffects: [] },
): OperationRun {
  return { outcome, ...extra };
}

/**
 * Runs a read: no plan, no receipt, and no current-state validation, because
 * nothing is about to change.
 */
async function runRead(
  options: RunOptions,
  invocation: OperationInvocation,
): Promise<OperationRun> {
  const outcome = await invokeHandler(options.operation, invocation);
  if (outcome.status === "error") {
    return runFor(errorOutcome(options.application, outcome.error, outcome.items));
  }
  return runFor(
    applicationOutcome({
      application: options.application,
      status: "ok",
      warnings: outcome.warnings ?? [],
      data: outcome.data,
      items: outcome.items,
      continuation: outcome.continuation,
    }),
  );
}

/**
 * Runs plan mode.
 *
 * Plan performs the non-mutating validation available now, records what it
 * read, and returns a reference. It is explicitly not authorization: nothing is
 * marked approved, and applying the recorded plan later re-reads everything.
 */
async function runPlan(
  options: RunOptions,
  invocation: OperationInvocation,
): Promise<OperationRun> {
  const preconditions = await readPreconditions(options.operation, invocation);
  if (!preconditions.ok) {
    return runFor(errorOutcome(options.application, preconditions.error));
  }

  const outcome = await invokeHandler(options.operation, {
    ...invocation,
    validated: preconditions.validated,
  });
  if (outcome.status === "error") {
    return runFor(errorOutcome(options.application, outcome.error));
  }
  if (outcome.plan === undefined) {
    return runFor(
      errorOutcome(
        options.application,
        createToolError({
          code: "unsupported_capability",
          message: `${options.application}: this operation does not support plan mode yet`,
          application: options.application,
        }),
      ),
    );
  }

  const warnings = [
    ...preconditions.warnings,
    ...(outcome.warnings ?? []),
    ...(outcome.plan.warnings ?? []),
  ];
  const record = options.context.state.plans.record({
    tool: options.operation.tool,
    variant: options.operation.variant,
    applications: [options.application],
    intent: options.input,
    requestedEffects: outcome.plan.requestedEffects,
    predictedEffects: outcome.plan.predictedEffects,
    warnings,
    observations: preconditions.observations,
  });

  return runFor(
    applicationOutcome({
      application: options.application,
      status: "ok",
      warnings,
      data: outcome.data,
      items: outcome.items,
    }),
    {
      requestedEffects: record.requestedEffects,
      predictedEffects: record.predictedEffects,
      readSet: record.readSet,
      plan: record.reference,
    },
  );
}

/**
 * Answers a repeat from the receipt an identical apply already produced.
 *
 * This runs before anything else, and that ordering is the point. A retry of a
 * mutation whose answer was lost arrives *after* that mutation may have changed
 * the very state its plan was validated against, so checking the plan first
 * would answer `stale_plan` and bury the outcome-unknown receipt — the only
 * record this server holds of a request upstream may have accepted.
 */
function replayReceipt(options: RunOptions, existing: ApplyRecord): OperationRun {
  return runFor(
    applicationOutcome({
      application: options.application,
      // A record whose outcome was never established is not a success to report
      // as one: the caller has to reconcile it, and a cheerful `ok` would
      // suggest there is nothing left to do.
      status: existing.state === "outcome_unknown" ? "error" : "ok",
      warnings: [
        "this exact mutation was already applied by this server; its existing receipt is returned and nothing was sent again",
        ...(existing.evidence === undefined ? [] : [existing.evidence]),
      ],
      // Replayed rather than recomputed: a bulk mutation that partly failed
      // must repeat as the partial result it was, not as a clean success.
      items: existing.items,
      error: existing.error,
    }),
    {
      requestedEffects: [],
      predictedEffects: [],
      ...(existing.job === undefined ? {} : { job: existing.job }),
      receipt: { reference: existing.reference, state: existing.state },
    },
  );
}

/**
 * Decides how a completed handler settles its receipt.
 *
 * The three answers are not interchangeable. One whose answer was lost settles
 * as outcome-unknown and stays reconcilable; a mutation nothing was sent for
 * settles as `failed`, which is the one state a later identical attempt may
 * reuse; everything else succeeded.
 *
 * Only the first two retain the per-item outcomes, because only they are ever
 * answered from. A repeat of a succeeded or outcome-unknown apply is served
 * entirely from its receipt, so a bulk mutation that partly failed has to keep
 * saying so. A `failed` receipt is never served from at all — the next
 * identical attempt re-runs the mutation and produces outcomes of its own,
 * which is the same fact that makes reusing that record safe. This call's
 * caller still sees them: they travel in the response envelope, which is where
 * outcomes nothing will be asked for a second time belong.
 *
 * An unknown outcome is checked first, and the order is the safety property. A
 * handler that reports both is saying it sent something whose result it could
 * not establish *and* that some part of the call never went out; reading that
 * as `failed` would license a retry of a mutation that may already have
 * applied, and would discard the only record that made reconciliation
 * possible. Rounding the other way costs at worst a reconciliation nobody
 * needed.
 */
function settlementForOutcome(
  outcome: Extract<Awaited<ReturnType<OperationDefinition["handler"]>>, { status: "ok" }>,
): ApplySettlement {
  if (outcome.outcomeUnknown !== undefined) {
    return { status: "outcome_unknown", error: outcome.outcomeUnknown, items: outcome.items };
  }
  if (outcome.unattempted !== undefined) {
    return { status: "failed", error: outcome.unattempted };
  }
  return { status: "succeeded", job: outcome.job, items: outcome.items };
}

/**
 * Runs apply mode.
 *
 * The order is the contract: answer a repeat from its existing receipt, then
 * validate current state, then claim the receipt, then send. A receipt claimed
 * after the request would be missing in the one case it exists for, and a
 * repeat of the same apply never reaches the instance a second time.
 */
async function runApply(
  options: RunOptions,
  invocation: OperationInvocation,
): Promise<OperationRun> {
  const claim: BeginApplyInput = {
    tool: options.operation.tool,
    variant: options.operation.variant,
    application: options.application,
    intent: options.input,
  };

  const existing = options.context.state.applies.find(claim);
  // A `failed` record is the one an attempt may reuse: upstream demonstrably
  // refused it, so re-running is a retry rather than a duplicate, and it goes
  // through current-state validation again like any other apply.
  if (existing !== undefined && existing.state !== "failed") {
    // A repeat of a write whose answer was lost first tries to establish what
    // it did, by reading, holding the claims of the titles it touched so the
    // reading and what it settles are serialized with every other writer to
    // them; one now shown not to have landed is retried below.
    const entry = options.context.state.titleLocks.unsettledEntry(existing.reference);
    const current =
      existing.state === "outcome_unknown" && entry?.landsBy !== undefined
        ? await options.context.state.titleLocks.runAll(pendingClaims(entry), () =>
            settleRepeat(options, existing),
          )
        : existing;
    if (!("state" in current)) {
      return runFor(errorOutcome(options.application, current));
    }
    if (current.state !== "failed") {
      return replayReceipt(options, current);
    }
  }

  // The titles this apply writes to are claimed before its current state is
  // read and released once its write has returned, so an overlapping apply to
  // the same title reads what this one left rather than what both found.
  const reader = options.operation.claims;
  if (reader === undefined) {
    // Holding nothing, it is never told it should have held something.
    return validateAndApply(options, invocation, claim) as Promise<OperationRun>;
  }
  let keys: readonly string[];
  try {
    keys = await reader(invocation);
  } catch (error) {
    return runFor(
      errorOutcome(options.application, toolErrorForThrown(error, invocation.application)),
    );
  }

  // The keys are read before they are held, so the title they name can change
  // in between: an album's lookup can name another artist by the time it is
  // read again. The read taken under the claims says which titles it decided
  // on, and one the call does not hold is taken and read again — once, because
  // a title that keeps changing under a call is not one it can act on.
  for (let attempt = 0; attempt < maxClaimAttempts; attempt += 1) {
    const held = keys;
    const run = await options.context.state.titleLocks.runAll(held, async () => {
      // An identical apply may have run while this one waited for the claims;
      // its receipt is the answer, rather than a validation against the state
      // that apply left behind.
      const settled = options.context.state.applies.find(claim);
      if (settled !== undefined && settled.state !== "failed") {
        const current = await settleRepeat(options, settled);
        if (!("state" in current)) {
          return runFor(errorOutcome(options.application, current));
        }
        if (current.state !== "failed") {
          return replayReceipt(options, current);
        }
      }
      const unsettled = await unsettledWrite(options, held);
      if (unsettled !== undefined) {
        return runFor(errorOutcome(options.application, unsettled));
      }
      const result = await validateAndApply(options, invocation, claim, held);
      if (
        !("unheld" in result) &&
        result.receipt?.state === "outcome_unknown" &&
        (result.unsettled !== undefined || held.length > 0)
      ) {
        // Only the titles the unresolved requests touched stay held back: a
        // title this call claimed and sent nothing to is not at risk. The
        // whole claim is the fallback where the operation could not say.
        const timeoutMs = invocation.adapter.client.timeoutMs ?? defaultUpstreamTimeoutMs;
        options.context.state.titleLocks.markUnsettled(
          result.receipt.reference,
          result.unsettled === undefined
            ? undefined
            : options.context.state.clock.now() + timeoutMs + landingMarginMs,
          result.unsettled?.requests ?? [
            {
              claims: held,
              items: [],
              verify: async () => ({ status: "unknown", evidence: "" }),
            },
          ],
          // Without a description of its requests, the call is not shown to
          // have done nothing, so it never settles as retryable on that basis.
          result.unsettled?.acknowledged ?? true,
        );
      }
      return result;
    });
    if (!("unheld" in run)) {
      return run;
    }
    keys = run.unheld;
  }
  return runFor(
    errorOutcome(
      options.application,
      createToolError({
        code: "conflict",
        message: `${options.application}: the titles this change depends on changed while it was being validated, and nothing was sent`,
        application: options.application,
      }),
    ),
  );
}

/**
 * How long after an abandoned request's deadline a write is still taken to be
 * able to land. An instance finishing a slow add — one that re-reads its
 * metadata service first — can answer well after this server stopped waiting.
 */
const landingMarginMs = 120_000;

/** The claims an unsettled write's pending requests still hold back. */
function pendingClaims(entry: UnsettledEntry): readonly string[] {
  return [
    ...new Set(
      entry.requests
        .filter((state) => state.status === "pending")
        .flatMap((state) => state.request.claims),
    ),
  ];
}

/**
 * Tries to settle the pending requests of unsettled writes by reading
 * upstream, sending nothing — only those touching `keys`, where given.
 *
 * Each request is settled on its own: `applied` where its effect is there to
 * see, `failed` where it is provably absent once it can no longer be landing,
 * and left pending otherwise. A write is settled once every one of its
 * requests is: `succeeded` where all applied, `failed` where all failed, and
 * otherwise `succeeded` with each item reporting its own request's outcome —
 * the partial result it was, never a blanket success. What the reads found
 * is kept as the receipt's evidence.
 */
async function settlePending(
  options: RunOptions,
  entries: readonly UnsettledEntry[],
  keys?: readonly string[],
): Promise<void> {
  const locks = options.context.state.titleLocks;
  const applies = options.context.state.applies;
  const wanted = keys === undefined ? undefined : new Set(keys);
  for (const entry of entries) {
    const resolution = applies.resolve(entry.receipt);
    if (!resolution.ok || resolution.record.state !== "outcome_unknown") {
      locks.clearUnsettled(entry.receipt);
      continue;
    }
    for (const state of entry.requests) {
      if (
        state.status !== "pending" ||
        (wanted !== undefined && !state.request.claims.some((claim) => wanted.has(claim)))
      ) {
        continue;
      }
      const verified = await state.request
        .verify()
        .catch(() => ({ status: "unknown" as const, evidence: "" }));
      if (verified.status === "applied") {
        state.status = "applied";
        state.evidence = verified.evidence;
        state.command = verified.command;
      } else if (
        verified.status === "absent" &&
        entry.landsBy !== undefined &&
        options.context.state.clock.now() >= entry.landsBy
      ) {
        state.status = "failed";
        state.evidence = verified.evidence;
      }
    }
    if (entry.requests.some((state) => state.status === "pending")) {
      continue;
    }

    const applied = entry.requests.filter((state) => state.status === "applied");
    const evidence = entry.requests
      .map((state) => state.evidence)
      .filter((sentence): sentence is string => sentence !== undefined && sentence !== "")
      .join("; ");
    const outcomes = new Map(
      entry.requests.flatMap((state) =>
        state.request.items.map((item) => [item.reference, { state, item }] as const),
      ),
    );
    // A started command a read found is followed through the job an answered
    // start would have projected for it.
    const started = applied.find((state) => state.command !== undefined)?.command;
    await applies.reconcile(entry.receipt, async (record) => {
      const failure =
        record.error ??
        createToolError({
          code: "unexpected_response",
          message: `${options.application}: the earlier write was not answered`,
          application: options.application,
        });
      // Failed — which a repeat may retry — only where nothing at all took
      // effect: no lost request landed, and no other request was answered.
      if (applied.length === 0 && !entry.acknowledged) {
        return { status: "failed", error: failure, evidence };
      }
      const job =
        started === undefined
          ? undefined
          : options.context.state.jobs.project({
              application: record.application,
              command: { name: started.name, upstreamId: started.upstreamId },
              observation: { state: started.state },
              cancellation: { supported: false },
            }).reference;
      return {
        status: "succeeded",
        evidence,
        ...(job === undefined ? {} : { job }),
        items: record.items?.map((item) => {
          const settled = outcomes.get(item.reference);
          if (settled === undefined) {
            return item;
          }
          // An item whose request landed reports exactly what a directly
          // answered success would have, disclosures included.
          return settled.state.status === "applied"
            ? { reference: item.reference, status: "ok", warnings: [...settled.item.warnings] }
            : { ...item, status: "error", error: item.error ?? failure };
        }),
      };
    });
    locks.clearUnsettled(entry.receipt);
  }
}

/**
 * The refusal of a write to titles an earlier write may still be changing,
 * naming when it can no longer be landing.
 */
function unsettledConflict(options: RunOptions, entries: readonly UnsettledEntry[]): ToolError {
  const landsBy = Math.max(...entries.map((entry) => entry.landsBy ?? Number.NaN));
  return createToolError({
    code: "conflict",
    message: `${options.application}: an earlier write to a title this change touches has not settled, and acting before it does could repeat it; nothing was sent`,
    application: options.application,
    remediation: Number.isFinite(landsBy)
      ? `Retry after ${new Date(landsBy).toISOString()}, when the earlier write can no longer be landing; a retry then reads whether it did.`
      : "Retry once the earlier write's receipt has been reconciled; read the title's current state first.",
  });
}

/**
 * Settles a repeat of an apply whose answer was lost, by reading, and answers
 * with its receipt as it now stands — or, where it is still unsettled, with
 * the refusal a different write to its titles gets, naming when to retry.
 */
async function settleRepeat(
  options: RunOptions,
  record: ApplyRecord,
): Promise<ApplyRecord | ToolError> {
  const entry = options.context.state.titleLocks.unsettledEntry(record.reference);
  // A write nothing can read to settle is answered from its receipt, as any
  // repeat of an unknown outcome is.
  if (record.state !== "outcome_unknown" || entry === undefined || entry.landsBy === undefined) {
    return record;
  }
  await settlePending(options, [entry]);
  const resolution = options.context.state.applies.resolve(record.reference);
  const current = resolution.ok ? resolution.record : record;
  return current.state === "outcome_unknown" ? unsettledConflict(options, [entry]) : current;
}

/**
 * The refusal of an apply to a title an earlier write left unsettled.
 *
 * Every pending request touching these titles is first settled by reading,
 * if it can be. A title another write may still be changing upstream is not
 * one this write can read and act on, so it is refused before anything is
 * read or sent, naming when the earlier write can no longer be landing. A
 * request touching other titles only does not stand in the way.
 */
async function unsettledWrite(
  options: RunOptions,
  held: readonly string[],
): Promise<ToolError | undefined> {
  const locks = options.context.state.titleLocks;
  await settlePending(options, locks.unsettledFor(held), held);
  const open = locks.unsettledFor(held);
  return open.length === 0 ? undefined : unsettledConflict(options, open);
}

/** How many times an apply takes its claims: the first time, and once more if the titles moved. */
const maxClaimAttempts = 2;

/**
 * Runs apply mode from its current-state validation on: validate, claim the
 * receipt, then send.
 *
 * Given the claims the call holds, a read whose decision rests on a title not
 * among them sends nothing and answers with the claims it needs instead.
 */
async function validateAndApply(
  options: RunOptions,
  invocation: OperationInvocation,
  claim: BeginApplyInput,
  held?: readonly string[],
): Promise<OperationRun | { readonly unheld: readonly string[] }> {
  const preconditions = await readPreconditions(options.operation, invocation);
  if (!preconditions.ok) {
    return runFor(errorOutcome(options.application, preconditions.error));
  }
  if (held !== undefined && preconditions.claims.some((key) => !held.includes(key))) {
    return { unheld: [...new Set([...held, ...preconditions.claims])] };
  }

  const plan = options.plan;
  if (plan !== undefined) {
    const comparison = compareReadSet(plan.readSet, fingerprintReadSet(preconditions.observations));
    if (comparison.status === "changed") {
      const moved = [...comparison.changed, ...comparison.missing].join(", ");
      return runFor(
        errorOutcome(
          options.application,
          createToolError({
            code: "stale_plan",
            message: `${options.application}: the state this plan validated has changed (${moved})`,
            application: options.application,
          }),
        ),
      );
    }
  }

  const attempt = options.context.state.applies.begin(claim);
  if (attempt.status === "replayed") {
    return replayReceipt(options, attempt.record);
  }

  const outcome = await invokeHandler(options.operation, {
    ...invocation,
    validated: preconditions.validated,
  });
  if (outcome.status === "error") {
    const settled = options.context.state.applies.settle(
      attempt.record.reference,
      settlementFor(outcome.error),
    );
    return runFor(errorOutcome(options.application, outcome.error, outcome.items), {
      requestedEffects: [],
      predictedEffects: [],
      receipt: { reference: attempt.record.reference, state: settled?.state ?? "failed" },
      ...(outcome.unsettled === undefined ? {} : { unsettled: outcome.unsettled }),
    });
  }

  // A handler that ran but could not establish what its request did settles as
  // outcome-unknown, never as a success. Reporting the mutation as succeeded
  // would both mislead the caller and close the record to reconciliation.
  const settled = options.context.state.applies.settle(
    attempt.record.reference,
    settlementForOutcome(outcome),
  );
  const failure = outcome.outcomeUnknown ?? outcome.unattempted;

  return runFor(
    applicationOutcome({
      application: options.application,
      // Neither an outcome nothing established nor a mutation that was never
      // sent is reported as `ok`. The receipt already says so, and an envelope
      // that said otherwise would describe the call more favorably than the
      // record it carries — a caller reading only the text summary would act on
      // a success that nothing observed. A replayed receipt in the same state
      // has always been reported this way; this is the first-time path
      // agreeing. The per-item outcomes travel either way, because they are
      // what says which selections failed.
      status: failure === undefined ? "ok" : "error",
      warnings: [...preconditions.warnings, ...(outcome.warnings ?? [])],
      data: outcome.data,
      items: outcome.items,
      error: failure,
    }),
    {
      requestedEffects: outcome.effects ?? plan?.requestedEffects ?? [],
      predictedEffects: [],
      ...(outcome.job === undefined ? {} : { job: outcome.job }),
      receipt: { reference: attempt.record.reference, state: settled?.state ?? "succeeded" },
      ...(outcome.unsettled === undefined ? {} : { unsettled: outcome.unsettled }),
    },
  );
}

async function runOperation(options: RunOptions): Promise<OperationRun> {
  const { context, request, operation, application } = options;

  if (!operation.applications.includes(application)) {
    return runFor(unsupportedOutcome(application, request.tool, undefined));
  }

  // Resolved before probing so an unconfigured application costs no request,
  // and so the handler below receives an adapter the type system has narrowed.
  const adapter = context.registry.adapter(application);
  if (adapter === undefined) {
    return runFor(unconfiguredOutcome(application));
  }

  if (operation.upstream === "required") {
    const support = checkOperationSupport(operation, await adapter.probe());
    if (support.status === "unconfigured") {
      return runFor(unconfiguredOutcome(application));
    }
    if (support.status === "unavailable") {
      return runFor(
        applicationOutcome({
          application,
          status: "unavailable",
          error: toolErrorForUpstreamFailure(support.failure, application),
        }),
      );
    }
    if (support.status === "unsupported") {
      return runFor(unsupportedOutcome(application, request.tool, support.requiredVersion));
    }
  }

  const invocation: OperationInvocation = {
    application,
    adapter,
    mode: request.mode,
    input: options.input,
    state: context.state,
    plan: options.plan,
  };

  switch (request.mode) {
    case "read":
      return runRead(options, invocation);
    case "plan":
      return runPlan(options, invocation);
    case "apply":
      return runApply(options, invocation);
  }
}

interface ResolvedPlanApply {
  readonly operation: OperationDefinition;
  readonly plan: PlanRecord;
  readonly input: unknown;
  readonly application: ApplicationId;
}

/** Turns a plan reference back into an intent this dispatcher can run. */
function resolvePlanApply(
  context: ToolContext,
  request: DispatchRequest,
  reference: string,
): ResolvedPlanApply | { readonly error: ToolError } {
  const resolution = context.state.plans.resolve(reference);
  if (!resolution.ok) {
    return { error: toolErrorForReferenceFailure(resolution.reason, "plan") };
  }

  const plan = resolution.record;
  if (plan.tool !== request.tool) {
    return {
      error: createToolError({
        code: "invalid_input",
        message: `that plan was created by ${plan.tool} and cannot be applied through ${request.tool}`,
      }),
    };
  }

  const operation = context.operations.find(plan.tool, plan.variant);
  if (operation === undefined) {
    return {
      error: createToolError({
        code: "unsupported_capability",
        message: `${plan.tool} no longer exposes the variant this plan was created for`,
      }),
    };
  }

  const application = plan.applications[0];
  if (application === undefined || plan.applications.length !== maxMutationApplications) {
    return {
      error: createToolError({
        code: "stale_plan",
        message: "that plan does not name exactly one application to apply it to",
      }),
    };
  }

  return { operation, plan, input: plan.intent, application };
}

function mutationDetail(runs: readonly OperationRun[]): MutationDetail {
  const single = runs.length === 1 ? runs[0] : undefined;
  return {
    requestedEffects: runs.flatMap((run) => [...run.requestedEffects]),
    predictedEffects: runs.flatMap((run) => [...run.predictedEffects]),
    ...(single?.readSet === undefined ? {} : { readSet: [...single.readSet] }),
    ...(single?.plan === undefined ? {} : { plan: single.plan }),
    ...(single?.job === undefined ? {} : { job: single.job }),
    ...(single?.receipt === undefined ? {} : { receipt: single.receipt }),
  };
}

/**
 * A mutation names exactly one application.
 *
 * The published mutation envelope carries one plan reference, one job
 * reference, and one receipt, and each of those describes a single instance.
 * Fanning a mutation across instances would produce records the envelope cannot
 * report, so the call is refused with an instruction instead — one extra call
 * per application, and nothing about what happened goes unreported.
 */
function refuseMultiApplicationMutation(targets: readonly ApplicationId[]): ToolError {
  return createToolError({
    code: "invalid_input",
    message: `name one application for this mutation; it currently targets ${targets.join(", ")}`,
  });
}

/**
 * The single path every domain tool takes to reach an adapter.
 *
 * The operation is resolved from the public tool name and the public variant
 * only; a caller-supplied string never names an internal operation. One
 * application's failure is confined to that application's outcome, and the
 * envelope reports the mix rather than concealing it.
 */
export async function dispatchOperation(
  context: ToolContext,
  request: DispatchRequest,
): Promise<ToolResult<unknown>> {
  const checked = checkReferences(context.state.references, request.input);
  if (!checked.ok) {
    return errorResult(checked.error);
  }

  const planned =
    request.planReference === undefined
      ? undefined
      : resolvePlanApply(context, request, request.planReference);
  if (planned !== undefined && "error" in planned) {
    return errorResult(planned.error);
  }

  if (planned !== undefined) {
    // The replayed intent carries the references the plan was created with, and
    // those are older than the plan reference itself. A queue or media
    // reference that has since expired must be rejected here, not handed to a
    // handler that would resolve it against nothing.
    const replayed = checkReferences(context.state.references, planned.input);
    if (!replayed.ok) {
      return errorResult(replayed.error);
    }
  }

  const operation = planned?.operation ?? context.operations.find(request.tool, request.variant);
  if (operation === undefined) {
    return errorResult(
      createToolError({
        code: "unsupported_capability",
        message: `${request.tool} does not expose the requested variant`,
      }),
    );
  }

  const targets =
    planned === undefined
      ? selectApplications(request.applications, operation, checked.binding.application)
      : [planned.application];

  if (request.mode !== "read" && targets.length > maxMutationApplications) {
    return errorResult(refuseMultiApplicationMutation(targets));
  }

  const runs = await Promise.all(
    targets.map((application) =>
      runOperation({
        context,
        request,
        operation,
        application,
        input: planned?.input ?? request.input,
        plan: planned?.plan,
      }),
    ),
  );

  return buildToolResult({
    applications: runs.map((run) => run.outcome),
    ...(request.mode === "read" ? {} : { mutation: mutationDetail(runs) }),
  });
}
