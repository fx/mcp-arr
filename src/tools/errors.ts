import { z } from "zod";
import { isMediaApplication } from "../adapters/library/model.js";
import { mediaApplicationProfiles } from "../adapters/media-application.js";
import { UnservedOperationError } from "../adapters/unserved.js";
import type { ApplicationId } from "../applications.js";
import { isUpstreamError, type UpstreamErrorKind } from "../http/errors.js";
import type { ReferenceFailureReason } from "../state/references.js";
import { applicationIdSchema, type ReferenceKind } from "./schemas/common.js";

/**
 * The stable tool error vocabulary. A code is part of the public contract: a
 * calling agent branches on it, so codes are never renamed and a new failure
 * mode reuses an existing code unless its recovery differs.
 */
export const toolErrorCodes = [
  "invalid_input",
  "unconfigured_application",
  "unsupported_capability",
  "unavailable_application",
  "upstream_authentication",
  "upstream_rejection",
  "rate_limit",
  "timeout",
  "stale_reference",
  "stale_plan",
  "conflict",
  "partial_failure",
  "unexpected_response",
  "not_found",
  "deployment_configuration",
  "metadata_unavailable",
] as const;

export type ToolErrorCode = (typeof toolErrorCodes)[number];

interface ToolErrorPolicy {
  /**
   * Whether the caller can reach a different outcome without operator
   * intervention. Unrecoverable codes still carry a remediation hint, but it
   * describes what an operator must change rather than what to retry.
   */
  readonly recoverable: boolean;
  /**
   * A static hint, which {@link defaultRemediation} can extend with what the
   * failing application's profile states. Neither holds upstream content, so a
   * hint can carry no response body, header, URL, or credential.
   */
  readonly remediation: string;
  /**
   * Whether this failure proves the application did not act.
   *
   * A mutation that fails is only safe to retry when nothing can have happened
   * upstream, so this is what decides whether a receipt settles as `failed` or
   * as outcome-unknown. It is deliberately conservative: a request that was
   * sent and whose answer this server could not make sense of proves nothing,
   * so it is not a refusal. Every code has to state its answer, which is what
   * makes a code added later face the question rather than inherit a default
   * that would permit a duplicate mutation.
   */
  readonly provesNoEffect: boolean;
}

const toolErrorPolicies: Readonly<Record<ToolErrorCode, ToolErrorPolicy>> = {
  invalid_input: {
    recoverable: true,
    remediation:
      "Correct the arguments to match the tool's declared input schema and call it again.",
    provesNoEffect: true,
  },
  unconfigured_application: {
    recoverable: false,
    remediation:
      "Set that application's URL and API-key environment variables and restart the server.",
    provesNoEffect: true,
  },
  unsupported_capability: {
    recoverable: false,
    remediation: "Call arr_capabilities to list the operations this instance supports.",
    provesNoEffect: true,
  },
  unavailable_application: {
    recoverable: true,
    remediation:
      "Wait before retrying. If it keeps failing, the application's operator has to check it.",
    provesNoEffect: false,
  },
  upstream_authentication: {
    recoverable: false,
    remediation: "Correct that application's API-key environment variable and restart the server.",
    provesNoEffect: true,
  },
  upstream_rejection: {
    recoverable: true,
    remediation: "Adjust the requested values to satisfy the application's own validation.",
    provesNoEffect: true,
  },
  rate_limit: {
    recoverable: true,
    remediation: "Wait before retrying and reduce the request rate or page size.",
    provesNoEffect: true,
  },
  timeout: {
    recoverable: true,
    remediation: "Retry once; if it persists, reduce the page size or check instance load.",
    provesNoEffect: false,
  },
  stale_reference: {
    recoverable: true,
    remediation: "Repeat the query that produced the reference and use the fresh one.",
    provesNoEffect: true,
  },
  stale_plan: {
    recoverable: true,
    remediation: "Create a new plan for the same intent and apply that plan reference.",
    provesNoEffect: true,
  },
  conflict: {
    recoverable: true,
    remediation: "Re-read the current state, resolve the conflicting change, then retry.",
    provesNoEffect: true,
  },
  partial_failure: {
    recoverable: true,
    remediation:
      "Follow the remediation of each failed application or item. If that means calling again, name only what failed.",
    provesNoEffect: false,
  },
  unexpected_response: {
    recoverable: false,
    remediation:
      "The application's operator has to check its version and the address this server uses for it.",
    provesNoEffect: false,
  },
  not_found: {
    recoverable: true,
    remediation: "Search for the title again and use an id the search returned.",
    provesNoEffect: true,
  },
  deployment_configuration: {
    recoverable: false,
    remediation:
      "The server's operator has to change its configuration before this call can succeed.",
    provesNoEffect: true,
  },
  metadata_unavailable: {
    recoverable: true,
    remediation: "The application's metadata source is failing; retry later.",
    provesNoEffect: false,
  },
};

export function toolErrorPolicy(code: ToolErrorCode): ToolErrorPolicy {
  return toolErrorPolicies[code];
}

/**
 * The hint an error of this code carries where its handler wrote none: the
 * code's own, and for a failing metadata service also the title lookup the
 * application still answers without it, where it has one.
 */
export function defaultRemediation(code: ToolErrorCode, application?: ApplicationId): string {
  const { remediation } = toolErrorPolicies[code];
  const lookup =
    code === "metadata_unavailable" && application !== undefined && isMediaApplication(application)
      ? mediaApplicationProfiles[application].libraryLookup
      : undefined;
  return lookup === undefined
    ? remediation
    : `${remediation.slice(0, -1)}, or look the title up by its ${lookup.idName} (${lookup.term}), which ${lookup.applicationName} answers from its own library for a title it holds.`;
}

export function isRecoverableToolErrorCode(code: ToolErrorCode): boolean {
  return toolErrorPolicies[code].recoverable;
}

/**
 * Whether a failed mutation can be retried without risking a duplicate.
 *
 * Only a failure that proves the application did not act qualifies. Everything
 * else leaves the outcome unknown, which is what keeps a lost or unreadable
 * answer from being mistaken for a refusal and re-sent.
 */
export function toolErrorProvesNoEffect(code: ToolErrorCode): boolean {
  return toolErrorPolicies[code].provesNoEffect;
}

/**
 * A normalized, caller-safe failure. It deliberately has no free-form details
 * field: everything it carries is either a typed discriminant, or a hint or
 * message this project produced. Raw upstream bodies, headers,
 * credential-bearing URLs, and stack traces have no field to travel in.
 */
export interface ToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly application?: ApplicationId;
  readonly recoverable: boolean;
  readonly remediation: string;
}

export const toolErrorSchema = z.strictObject({
  code: z.enum(toolErrorCodes),
  message: z.string().min(1),
  application: applicationIdSchema.optional(),
  recoverable: z.boolean(),
  remediation: z.string().min(1),
});

export interface ToolErrorInput {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly application?: ApplicationId | undefined;
  /**
   * A hint naming the one next step that resolves this particular
   * failure, where the code's own hint would send the caller somewhere less
   * useful. It is text this project wrote, may name a reference this
   * server minted, and is never built from upstream content.
   */
  readonly remediation?: string | undefined;
}

export function createToolError(input: ToolErrorInput): ToolError {
  const policy = toolErrorPolicies[input.code];
  return {
    code: input.code,
    message: input.message,
    ...(input.application === undefined ? {} : { application: input.application }),
    recoverable: policy.recoverable,
    remediation: input.remediation ?? defaultRemediation(input.code, input.application),
  };
}

/**
 * Sums up several failures without naming a step of its own: each failure
 * carries its remediation, so the summary points there, and it is recoverable
 * only where one of them is.
 */
export function createSummaryError(
  input: Omit<ToolErrorInput, "remediation">,
  failures: readonly (ToolError | undefined)[],
): ToolError {
  const { remediation } = toolErrorPolicies.partial_failure;
  return {
    ...createToolError({ ...input, remediation }),
    recoverable: failures.some((failure) => failure?.recoverable === true),
  };
}

/** Whether an error sends the caller to the remediation of each failure, also after its own. */
export function pointsToEachFailure(error: ToolError): boolean {
  return error.remediation.includes(toolErrorPolicies.partial_failure.remediation);
}

/**
 * Maps the upstream boundary's failure kinds onto the public codes.
 *
 * `not-found` becomes `stale_reference` because an upstream resource that no
 * longer exists and a process-local reference that no longer resolves have the
 * same remedy: re-run the query that produced the reference. That reading holds
 * only where the caller named the resource, which is what
 * {@link UpstreamRequestOrigin} decides.
 */
const upstreamErrorCodes: Readonly<Record<UpstreamErrorKind, ToolErrorCode>> = {
  "invalid-request": "invalid_input",
  unavailable: "unavailable_application",
  timeout: "timeout",
  authentication: "upstream_authentication",
  validation: "upstream_rejection",
  "not-found": "stale_reference",
  "rate-limit": "rate_limit",
  "unexpected-response": "unexpected_response",
  "metadata-unavailable": "metadata_unavailable",
};

/**
 * Where the failing request's target came from, for the one classification that
 * turns on it.
 *
 * A `caller_reference` request names something the caller supplied, so a miss is
 * a stale reference and refreshing it is a remedy the caller can act on. A
 * `server_composed` request names only what this server chose — a route from its
 * own table — so the same miss says the request was wrong, and the error
 * contract requires it to be reported as an unexpected response rather than as a
 * recoverable failure whose remediation describes refreshing a reference the
 * caller never supplied.
 */
export type UpstreamRequestOrigin = "caller_reference" | "server_composed";

export function toolErrorCodeForUpstreamKind(
  kind: UpstreamErrorKind,
  origin: UpstreamRequestOrigin = "caller_reference",
): ToolErrorCode {
  if (kind === "not-found" && origin === "server_composed") {
    return "unexpected_response";
  }
  return upstreamErrorCodes[kind];
}

/**
 * Normalizes an already-redacted upstream failure. `UpstreamError` messages are
 * built from typed discriminants by the HTTP boundary, so reusing the message
 * here keeps a single redaction boundary rather than adding a second one.
 */
export function toolErrorForUpstreamFailure(
  failure: { readonly kind: UpstreamErrorKind; readonly message: string },
  application: ApplicationId,
  origin: UpstreamRequestOrigin = "caller_reference",
): ToolError {
  return createToolError({
    code: toolErrorCodeForUpstreamKind(failure.kind, origin),
    message: failure.message,
    application,
  });
}

/**
 * Routes that name no record: lists, lookups by text, and settings.
 *
 * Filters on them select rows, so a 404 says that the route is missing and not
 * that something a reference named is gone. A route asked for one record's
 * details by a query parameter, such as `episode`, `release`, or `rename`, is
 * not listed, because an application may answer 404 for that record.
 */
const recordlessRoutes: ReadonlySet<string> = new Set([
  "artist",
  "blocklist",
  "calendar",
  "collection",
  "command",
  "diskspace",
  "health",
  "history",
  "history/since",
  "indexer",
  "indexerflag",
  "indexerstats",
  "indexerstatus",
  "language",
  "metadataprofile",
  "movie",
  "qualitydefinition",
  "qualityprofile",
  "queue",
  "queue/status",
  "rootfolder",
  "series",
  "tag",
  "wanted/cutoff",
  "wanted/missing",
  "album/lookup",
  "artist/lookup",
  "movie/lookup",
  "series/lookup",
]);

/**
 * Normalizes a thrown value as {@link toolErrorForThrown} does, taking the
 * origin of a request from its route.
 *
 * For a read, or a write whose receipt is settled without this error's code,
 * since `unexpected_response` alone leaves a write's outcome unknown.
 */
export function toolErrorForRoute(error: unknown, application: ApplicationId): ToolError {
  const recordless =
    isUpstreamError(error) &&
    error.operation !== undefined &&
    recordlessRoutes.has(error.operation);
  return toolErrorForThrown(
    error,
    application,
    recordless ? "server_composed" : "caller_reference",
  );
}

/**
 * Explains why a process-local reference did not resolve.
 *
 * Every reason maps onto one of two codes: one for a plan, whose remedy is to
 * create a new one, and one for every other kind. There the remedy is to repeat
 * the query that produced the reference, except for a reference of the wrong
 * kind: a fresh one of that kind is refused as well, so the hint names the kind
 * to pass. The messages differ so a caller learns whether its reference is simply
 * gone, belongs to a previous process lifetime, or was never one this server
 * issued — without any of those distinctions becoming a new code to branch on.
 *
 * A write produces a job reference, so `toolErrorForJobReference` in
 * `jobs.ts` replaces the hint for that kind.
 */
export function toolErrorForReferenceFailure(
  reason: ReferenceFailureReason,
  kind: ReferenceKind,
  application?: ApplicationId,
): ToolError {
  const noun = kind.replaceAll("_", " ");
  const article = /^[aeiou]/u.test(noun) ? "an" : "a";
  const describe = (): string => {
    switch (reason) {
      case "malformed":
        return `that value was never issued as a ${noun} reference by this server`;
      case "wrong_kind":
        return `that reference is not a ${noun} reference`;
      case "foreign_lifetime":
        return `that ${noun} reference was issued before this server process started`;
      case "unknown":
        return `this server no longer holds that ${noun} reference`;
      case "expired":
        return `that ${noun} reference has expired`;
    }
  };

  return createToolError({
    // A plan that cannot be resolved and a plan whose preconditions moved are
    // the same problem to the caller: the recorded plan is no longer usable.
    code: kind === "plan" ? "stale_plan" : "stale_reference",
    message: describe(),
    application,
    remediation:
      reason === "wrong_kind" && kind !== "plan"
        ? `Pass ${article} ${noun} reference instead. A new reference of the kind given here is refused as well.`
        : undefined,
  });
}

/**
 * Normalizes an arbitrary thrown value. Anything that is not an
 * {@link isUpstreamError} result is reported with a static message: its own
 * message may embed a URL, a response body, or a configured API key.
 */
export function toolErrorForThrown(
  error: unknown,
  application?: ApplicationId,
  origin: UpstreamRequestOrigin = "caller_reference",
): ToolError {
  if (isUpstreamError(error)) {
    return toolErrorForUpstreamFailure(error, error.application, origin);
  }
  if (error instanceof UnservedOperationError) {
    return createToolError({
      code: "unsupported_capability",
      message: error.message,
      application: error.application,
    });
  }
  return createToolError({
    code: "unexpected_response",
    message:
      application === undefined
        ? "the request failed unexpectedly"
        : `${application}: the request failed unexpectedly`,
    application,
  });
}
