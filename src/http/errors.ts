import type { ApplicationId } from "../applications.js";
import { describeUpstreamPathProblem, type UpstreamPathProblem } from "../config/base-url.js";

export const upstreamErrorKinds = [
  "invalid-request",
  "unavailable",
  "timeout",
  "authentication",
  "validation",
  "not-found",
  "rate-limit",
  "unexpected-response",
  "metadata-unavailable",
] as const;

export type UpstreamErrorKind = (typeof upstreamErrorKinds)[number];

/**
 * The answer an application gives when the metadata service it depends on
 * failed, rather than the instance, the request, or something in front of it:
 * a status, and a JSON error body whose `message` carries one of the phrases the
 * application writes for such a failure.
 *
 * Stated per application by its profile, so only the application whose own
 * description identifies the answer is ever read this way, and a matching
 * status alone is never enough.
 */
export interface MetadataFailure {
  readonly status: number;
  /**
   * Phrases of which the error body's `message` carries at least one where it
   * reports that failure. A message can quote the caller's search term, so where
   * it does, a phrase holds more than the service's name.
   */
  readonly messagePhrases: readonly string[];
}

/** Why a request body could not be sent. Currently one case, kept typed. */
export type UpstreamBodyProblem = "unserializable";

export interface UpstreamErrorDetails {
  readonly application: ApplicationId;
  /**
   * The relative upstream route, such as `system/status`. Never a full URL, and
   * omitted only when the request was rejected before a route was resolved.
   */
  readonly operation?: string | undefined;
  readonly status?: number | undefined;
  readonly timeoutMs?: number | undefined;
  /**
   * Why a path was unusable. A typed discriminant rather than a free string, so
   * a caller-supplied path can never be smuggled into the message.
   */
  readonly pathProblem?: UpstreamPathProblem | undefined;
  /**
   * Why a request body was unusable, for the same reason and in the same form.
   * A serializer's own message can quote the value it choked on, so the value
   * never travels: only this discriminant does.
   */
  readonly bodyProblem?: UpstreamBodyProblem | undefined;
}

export interface SerializedUpstreamError {
  readonly name: string;
  readonly kind: UpstreamErrorKind;
  readonly application: ApplicationId;
  readonly operation: string | undefined;
  readonly status: number | undefined;
  readonly pathProblem: UpstreamPathProblem | undefined;
  readonly bodyProblem: UpstreamBodyProblem | undefined;
  readonly message: string;
}

function describeStatus(status: number | undefined): string {
  return status === undefined ? "" : ` (status ${status})`;
}

function formatMessage(kind: UpstreamErrorKind, details: UpstreamErrorDetails): string {
  const subject =
    details.operation === undefined
      ? `${details.application}: the request`
      : `${details.application}: the request to ${details.operation}`;
  switch (kind) {
    case "invalid-request":
      // Which part of the request was unusable is named, because a failure that
      // blamed the path for a body this project could not serialize would point
      // at the wrong fault — and at the wrong system.
      if (details.bodyProblem !== undefined) {
        return `${details.application}: the request was not sent because its body could not be serialized as JSON`;
      }
      return `${details.application}: the request was not sent because its path ${
        details.pathProblem === undefined
          ? "is unusable"
          : describeUpstreamPathProblem(details.pathProblem)
      }`;
    case "unavailable":
      return details.status === undefined
        ? `${subject} could not reach the instance`
        : `${subject} was answered as unavailable${describeStatus(details.status)}`;
    case "timeout":
      return details.timeoutMs === undefined
        ? `${subject} timed out`
        : `${subject} timed out after ${details.timeoutMs}ms`;
    case "authentication":
      return `${subject} was rejected by the instance's API key check${describeStatus(details.status)}`;
    case "validation":
      return `${subject} was rejected as invalid by the instance${describeStatus(details.status)}`;
    case "not-found":
      return `${subject} did not match an existing resource${describeStatus(details.status)}`;
    case "rate-limit":
      return `${subject} was rate limited by the instance${describeStatus(details.status)}`;
    case "unexpected-response":
      return `${subject} returned an unexpected response${describeStatus(details.status)}`;
    case "metadata-unavailable":
      return `${subject} failed because the instance's metadata service is unavailable${describeStatus(details.status)}`;
  }
}

/**
 * A normalized upstream failure. It deliberately carries no response body, no
 * response headers, no request URL, and no `cause`, so a configured API key can
 * never be reached through the error, its message, or its serialized form.
 */
export class UpstreamError extends Error {
  readonly kind: UpstreamErrorKind;
  readonly application: ApplicationId;
  readonly operation: string | undefined;
  readonly status: number | undefined;
  readonly pathProblem: UpstreamPathProblem | undefined;
  readonly bodyProblem: UpstreamBodyProblem | undefined;

  constructor(kind: UpstreamErrorKind, details: UpstreamErrorDetails) {
    super(formatMessage(kind, details));
    this.name = "UpstreamError";
    this.kind = kind;
    this.application = details.application;
    this.operation = details.operation;
    this.status = details.status;
    this.pathProblem = details.pathProblem;
    this.bodyProblem = details.bodyProblem;
  }

  toJSON(): SerializedUpstreamError {
    return {
      name: this.name,
      kind: this.kind,
      application: this.application,
      operation: this.operation,
      status: this.status,
      pathProblem: this.pathProblem,
      bodyProblem: this.bodyProblem,
      message: this.message,
    };
  }
}

export function isUpstreamError(value: unknown): value is UpstreamError {
  return value instanceof UpstreamError;
}

/**
 * The kind a failing status is reported as.
 *
 * A 502, 503 or 504 says that the application, or something in front of it, is
 * unavailable for now, so a read can be repeated later. Any other request may
 * still have been passed on, so its answer is not reported as one to wait out.
 */
export function upstreamErrorKindForStatus(status: number, method: string): UpstreamErrorKind {
  switch (status) {
    case 400:
    case 422:
      return "validation";
    case 401:
    case 403:
      return "authentication";
    case 404:
      return "not-found";
    case 429:
      return "rate-limit";
    case 502:
    case 503:
    case 504:
      return method === "GET" ? "unavailable" : "unexpected-response";
    default:
      return "unexpected-response";
  }
}
