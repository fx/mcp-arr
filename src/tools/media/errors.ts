import { z } from "zod";
import { mediaDefaultVariable } from "../../config/environment.js";
import type { MediaDefaultSetting } from "../../config/media-kinds.js";
import {
  type ToolErrorCode,
  toolErrorCodes,
  toolErrorForThrown,
  toolErrorPolicy,
} from "../errors.js";
import { kindProfiles, type TitleKind } from "./kinds.js";

/**
 * The `media` toolset's normalized failure.
 *
 * The same stable codes the `arr` toolset uses, with nothing that names the
 * application behind a kind. Both the message and the remediation are chosen
 * from the tables below by kind and code and never carry upstream text: an
 * upstream failure's own message names the application and the route it was
 * sending to, which is exactly the vocabulary this toolset keeps away from its
 * callers.
 */
export interface MediaError {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly recoverable: boolean;
  readonly remediation: string;
}

/** Built over a code schema so the published copy can loosen it to a string. */
export function mediaErrorShape<TCode extends z.ZodType>(code: TCode) {
  return z.strictObject({
    code,
    message: z.string().min(1),
    recoverable: z.boolean(),
    remediation: z.string().min(1),
  });
}

export const mediaErrorSchema = mediaErrorShape(z.enum(toolErrorCodes));

/**
 * Why the deployment's own configuration did not decide a choice an add needs.
 *
 * `unknown` is a configured value that names nothing on the instance, `none` is
 * an instance with nothing to choose from, `ambiguous` is several candidates
 * and no configured choice, and `no_resolution` is a request for a resolution
 * that no quality profile's cutoff states.
 */
export type DeploymentProblem =
  | {
      readonly setting: MediaDefaultSetting;
      readonly reason: "unknown" | "none" | "ambiguous";
    }
  | { readonly setting: "resolution" };

/** The wording each code reads with, for a kind's titles. */
const messages: Readonly<Record<ToolErrorCode, (noun: string) => string>> = {
  invalid_input: () => "the arguments were not accepted",
  unconfigured_application: (noun) => `${noun} are not available on this server`,
  unsupported_capability: (noun) => `the source of ${noun} runs a version this server cannot use`,
  unavailable_application: (noun) => `the source of ${noun} is unavailable`,
  upstream_authentication: (noun) => `the source of ${noun} refused this server's credentials`,
  upstream_rejection: (noun) => `the source of ${noun} refused the request`,
  rate_limit: (noun) => `the source of ${noun} is limiting requests`,
  timeout: (noun) => `the source of ${noun} did not answer in time`,
  stale_reference: (noun) => `the source of ${noun} answered in a way this server cannot use`,
  stale_plan: (noun) => `the source of ${noun} answered in a way this server cannot use`,
  conflict: (noun) => `the source of ${noun} reported a conflicting change`,
  partial_failure: () => "some of the request did not complete",
  unexpected_response: (noun) => `the source of ${noun} answered in a way this server cannot use`,
  not_found: () => "no title of that kind has that id",
  deployment_configuration: (noun) =>
    `this server's configuration does not decide how to add ${noun}`,
  metadata_unavailable: (noun) => `the metadata source of ${noun} is failing`,
};

/**
 * What a caller can do about each code, for a kind's titles.
 *
 * Exhaustive over the codes, so a code added later has to be given its own
 * wording here rather than fall through to one that names something a caller
 * of this toolset was never told about. The stale codes are never produced by
 * this toolset — it mints no references — and read like an unexpected
 * response for the same reason {@link mediaErrorFor} maps them onto one.
 */
const remediations: Readonly<Record<ToolErrorCode, (kind: TitleKind) => string>> = {
  invalid_input: () =>
    "Correct the arguments to match the tool's declared input schema and call it again.",
  unconfigured_application: (kind) =>
    `${kindProfiles[kind].pluralSentence} are not available on this server; ask its operator to configure them.`,
  unsupported_capability: (kind) =>
    `Ask this server's operator to upgrade the source of ${kindProfiles[kind].plural}.`,
  unavailable_application: (kind) =>
    `Retry later; if it persists, ask this server's operator to check the source of ${kindProfiles[kind].plural}.`,
  upstream_authentication: (kind) =>
    `Ask this server's operator to correct the credentials for the source of ${kindProfiles[kind].plural}.`,
  upstream_rejection: (kind) =>
    `Sending the same request again will not help. Ask this server's operator to check why the source of ${kindProfiles[kind].plural} refused it.`,
  rate_limit: () => "Wait before retrying.",
  timeout: () => "Retry once; if it persists, wait before trying again.",
  stale_reference: (kind) =>
    `Ask this server's operator to check the version of the source of ${kindProfiles[kind].plural}.`,
  stale_plan: (kind) =>
    `Ask this server's operator to check the version of the source of ${kindProfiles[kind].plural}.`,
  conflict: () => "Find the title again to see its current state, then retry.",
  partial_failure: () => "Retry the call.",
  unexpected_response: (kind) =>
    `Ask this server's operator to check the version of the source of ${kindProfiles[kind].plural}.`,
  not_found: () => "Search for the title again and use an id the search returned.",
  deployment_configuration: () =>
    "Ask this server's operator to correct its configuration before retrying.",
  // A status finds the title in the application's own library, without its metadata service.
  metadata_unavailable: () =>
    "Retry later. media_status can still check a title by its id if it is already in the library.",
};

/**
 * A handler that failed in a way it did not report, which belongs to the call
 * rather than to any one kind. It says nothing about what was sent before, so
 * only a call of a tool that changes nothing is safe to repeat.
 */
export function unexpectedFailure(message: string, readOnly: boolean): MediaError {
  return {
    code: "unexpected_response",
    message,
    recoverable: readOnly,
    remediation: readOnly
      ? "Retry the call; if it fails again, ask this server's operator to report it."
      : "The outcome is unknown, and the call may have taken effect. Do not repeat it: ask " +
        "this server's operator to check what it did.",
  };
}

/**
 * Whether the caller can change what each code reports. A refusal is one more
 * thing only the operator can: this server composes every request from a title's
 * id, so the same call is refused again.
 */
function isRecoverable(code: ToolErrorCode): boolean {
  return code !== "upstream_rejection" && toolErrorPolicy(code).recoverable;
}

/** A failure of one code for one kind of title. */
export function mediaError(kind: TitleKind, code: ToolErrorCode): MediaError {
  return {
    code,
    message: messages[code](kindProfiles[kind].plural),
    recoverable: isRecoverable(code),
    remediation: remediations[code](kind),
  };
}

/**
 * A failure the upstream boundary already normalized, reworded for a kind.
 *
 * The code survives and the upstream message does not. A stale code cannot be
 * the caller's doing here, since a `media` call names a title by a stable id
 * and never by something this server minted, so it is reported as the
 * unexpected response it is.
 */
export function mediaErrorForCode(kind: TitleKind, code: ToolErrorCode): MediaError {
  return mediaError(
    kind,
    code === "stale_reference" || code === "stale_plan" ? "unexpected_response" : code,
  );
}

/**
 * A lookup of the text a caller chose that failed. Other text can avoid a
 * refusal. For a kind whose search by id needs no metadata source for a title
 * the library holds, that search is offered where the text looked up was not
 * an id.
 */
export function searchError(kind: TitleKind, code: ToolErrorCode, byId: boolean): MediaError {
  const error = mediaErrorForCode(kind, code);
  if (code === "upstream_rejection") {
    return {
      ...error,
      recoverable: true,
      remediation: `Search with different text. If that is refused too, ask this server's operator to check the source of ${kindProfiles[kind].plural}.`,
    };
  }
  const { searchableAs } = kindProfiles[kind].identity;
  return code === "metadata_unavailable" && !byId && searchableAs !== undefined
    ? {
        ...error,
        remediation: `Retry later. If the title is already in the library, media_find with the ${searchableAs} as text can still find it.`,
      }
    : error;
}

/**
 * What to do about a search whose failure does not prove that it did not
 * start. Only the operator can settle what became of it: media_status shows the
 * title's downloads, not which search they came from or whether one is running.
 */
export const unconfirmedSearch = {
  recoverable: false,
  remediation:
    "The search may have started, so do not search again. Ask this server's operator to " +
    "check what became of it.",
} as const;

/** What to do about a hold that usually ends by itself, which finding the title again does not show. */
export const waitForChange =
  "An earlier change may not have finished. Retry later; if it persists, ask this server's operator to check it.";

/** A conflict with a change that looks unfinished here or in the application. */
export function stillRunningError(kind: TitleKind): MediaError {
  return { ...mediaError(kind, "conflict"), remediation: waitForChange };
}

/** A failure thrown while serving one kind, normalized as above. */
export function mediaErrorFor(kind: TitleKind, thrown: unknown): MediaError {
  return mediaErrorForCode(
    kind,
    toolErrorForThrown(thrown, kindProfiles[kind].application, "server_composed").code,
  );
}

/**
 * How a message names the thing each setting chooses, keyed by every setting
 * so one declared later fails to compile here until it is named.
 */
const settingNouns: Readonly<Record<MediaDefaultSetting, string>> = {
  qualityProfile: "quality profile",
  rootFolder: "root folder",
  metadataProfile: "metadata profile",
};

function describeDeploymentProblem(
  kind: TitleKind,
  problem: DeploymentProblem,
): { readonly message: string; readonly remediation: string } {
  const noun = kindProfiles[kind].plural;
  if (problem.setting === "resolution") {
    return {
      message: `no quality profile for ${noun} has a cutoff with a known resolution`,
      remediation:
        `Ask this server's operator to give a quality profile for ${noun} a cutoff quality ` +
        "with a known resolution.",
    };
  }

  const variable = mediaDefaultVariable(kind, problem.setting);
  const thing = settingNouns[problem.setting];
  switch (problem.reason) {
    case "unknown":
      return {
        message: `${variable} names a ${thing} the source of ${noun} does not have`,
        remediation: `Ask this server's operator to correct ${variable} to name an existing ${thing}.`,
      };
    case "none":
      return {
        message: `the source of ${noun} has no ${thing} to add them with`,
        remediation: `Ask this server's operator to create a ${thing} for ${noun} and set ${variable} to it.`,
      };
    case "ambiguous":
      return {
        message: `the source of ${noun} has several ${thing}s and ${variable} is not set`,
        remediation: `Ask this server's operator to set ${variable} to the ${thing} new ${noun} should use.`,
      };
  }
}

/**
 * A failure only the operator can correct, naming what has to change.
 *
 * This is the one failure whose remediation does name the instance's own
 * concepts, because it is addressed to the operator through the caller and the
 * operator has to know which variable, or which setting, to change.
 *
 * `otherForm` words how the same add, with or without a resolution, can go
 * ahead, which the caller can do by itself.
 */
export function deploymentError(
  kind: TitleKind,
  problem: DeploymentProblem,
  otherForm?: string,
): MediaError {
  const { message, remediation } = describeDeploymentProblem(kind, problem);
  return {
    code: "deployment_configuration",
    message,
    recoverable: otherForm !== undefined || toolErrorPolicy("deployment_configuration").recoverable,
    remediation:
      otherForm === undefined
        ? remediation
        : `${remediation} Or add it again ${otherForm}, which does not need this.`,
  };
}

/**
 * A title that has to be in the library for the call to mean anything, and is
 * not. The remediation names the tool that puts it there.
 */
export function notInLibraryError(kind: TitleKind): MediaError {
  return {
    code: "conflict",
    message: `that ${kindProfiles[kind].singular} is not in the library`,
    recoverable: toolErrorPolicy("conflict").recoverable,
    remediation: "Add it with media_add first.",
  };
}

/**
 * An id no artist in the library has. The library may hold that artist under
 * another id its own was merged into, so it is found again before it is added.
 * Several artists can share a name, so the caller confirms which one was found.
 * The lookup can also still return the old id, which only the operator can settle.
 */
export function unknownArtistIdError(kind: TitleKind): MediaError {
  return {
    ...notInLibraryError(kind),
    message: `no ${kindProfiles[kind].singular} in the library has that id`,
    remediation:
      "Find the title again and make sure it is the intended one. If it is not in the library, add it with media_add first. If it is in the library with another id, retry with that one. If it is in the library with the id you used, ask this server's operator to check it.",
  };
}

/** A title the library may hold under another id, which the lookup may not know yet. */
export function mergedIdError(kind: TitleKind): MediaError {
  return {
    ...mediaError(kind, "conflict"),
    message: `that ${kindProfiles[kind].singular} may be in the library under another id`,
    remediation:
      "Find the title again and make sure it is the intended one. If it is in the library with another id, retry with that one. Otherwise ask this server's operator to check it.",
  };
}

/** One of each distinct failure, in the order they were first met. */
export function distinctErrors(errors: readonly MediaError[]): MediaError[] {
  const seen = new Map<string, MediaError>();
  for (const error of errors) {
    const key = `${error.code}\u0000${error.message}\u0000${error.remediation}`;
    if (!seen.has(key)) {
      seen.set(key, error);
    }
  }
  return [...seen.values()];
}
