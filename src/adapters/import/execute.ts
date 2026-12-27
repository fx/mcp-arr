import type { UpstreamBody, UpstreamClient } from "../../http/client.js";
import { createToolError, type ToolError } from "../../tools/errors.js";
import { readAcceptedCommand, type StartedCommand } from "../acquisition/commands.js";
import { literalRedaction } from "../acquisition/parse.js";
import type { MediaApplication } from "../library/model.js";
import { manualImportCommandName, mediaApplicationProfiles } from "../media-application.js";
import { UnservedOperationError } from "../unserved.js";
import {
  type CandidateOrigin,
  type ImportScanContext,
  importFileFields,
  knownLiterals,
  recoverCandidateRow,
  rowEpisodeIds,
  type UpstreamCandidate,
  type UpstreamMappingPatch,
} from "./candidates.js";

/**
 * Manual-import execution.
 *
 * This is the one place in the project that asks an application to move a file
 * on the operator's disk, and three rules shape it.
 *
 * **One command name, and it is a constant.** The upstream command endpoint
 * takes any name a caller writes; nothing here forwards one. `ManualImport` is
 * a literal the media application profile writes once and builds every command
 * body around, so no published input, and no field of any reference, can reach
 * the `name` an instance is asked to run.
 *
 * **Every field is assembled, never forwarded.** The scan row the instance
 * returned is read for the values this project models — the mapping, the
 * quality it parsed, the languages, the release group, the indexer flags — and
 * each is written into the request by name. The row is not spread in, so a
 * property an instance adds cannot arrive in a command payload by existing, and
 * a caller has no channel into it at all.
 *
 * **The path is recovered and never remembered.** A file's canonical path is
 * re-derived from the instance immediately before the command is built, by the
 * same digest match a correction uses, and it goes straight into the request.
 * No reference, no plan, and no result holds one.
 */

const commandRoute = "command";

/**
 * How the source file is treated. `auto` lets the application decide from the
 * download client's own configuration, which is what a caller usually wants and
 * is still explicit: the published schema has no default, so a caller states
 * one every time.
 */
export const importModes = ["auto", "move", "copy"] as const;

export type ImportMode = (typeof importModes)[number];

/** The series or movie, and the episodes, one file is to be imported into. */
export interface ImportTargets {
  readonly mediaId: number;
  /** Empty for a movie. */
  readonly episodeIds: readonly number[];
}

/** One file an import will act on, named by what a reference retained. */
export interface ImportFileRequest {
  readonly origin: CandidateOrigin;
  /** The digest of the file this reference stands for. */
  readonly identity: string;
  /** The mapping the caller selected, as the validation just re-sent it. */
  readonly patch: UpstreamMappingPatch;
  /**
   * What the file was approved to be imported into, where the caller pinned
   * it. The command built for the file is held to it immediately before it is
   * sent: a file whose recovered mapping now names anything else is not
   * imported, because nothing was checked about where it would now land.
   */
  readonly approved?: ImportTargets | undefined;
}

/**
 * One file's entry in the command, and what a caller is told it stands for.
 *
 * The entry is what goes upstream and the identity is what comes back to the
 * caller, so a result can name a file without either naming its location.
 */
interface PreparedFile {
  readonly identity: string;
  readonly entry: UpstreamBody;
}

export type ImportSubmission =
  | { readonly status: "ok"; readonly command: StartedCommand }
  /**
   * One file could not be found again between validation and submission.
   *
   * It carries the identity so the caller learns which file, and the typed
   * error the rest of this surface gives for a target that has gone. Nothing is
   * submitted: a partial import of the files that were still there would act on
   * a selection the caller never approved.
   */
  | { readonly status: "absent"; readonly identity: string; readonly error: ToolError }
  | { readonly status: "unmapped"; readonly identity: string; readonly error: ToolError }
  /**
   * One file would be imported somewhere other than it was approved for, or
   * now names an episode the application does not identify.
   * Nothing is submitted, for the same reason a file that has gone stops the
   * whole submission.
   */
  | { readonly status: "moved"; readonly identity: string; readonly error: ToolError }
  /** The caller's last check, run once every file was recovered, withheld the command. */
  | { readonly status: "withheld"; readonly error: ToolError };

export interface ImportSubmissionOptions {
  /**
   * Runs once every file has been recovered and held to its pinned target,
   * immediately before the command is sent. Answering `false` withholds the
   * command; once it answers `true`, the command is sent.
   */
  readonly confirm?: (() => Promise<boolean>) | undefined;
  /** Called right before the command is sent: a failure without it sent nothing. */
  readonly onDispatch?: (() => void) | undefined;
}

/**
 * Builds one file's entry, field by named field.
 *
 * The mapping, the quality, the languages, the release group and the download
 * identity come from {@link importFileFields}, which is the same assembly the
 * reprocess that validated this file used — so what is imported is what the
 * validation approved rather than a second assembly of it that could drift from
 * the first. The indexer flags are added here because a command carries them
 * and a reprocess does not.
 */
function prepareFile(
  context: ImportScanContext,
  row: UpstreamCandidate,
  path: string,
  patch: UpstreamMappingPatch,
  identity: string,
): PreparedFile {
  return {
    identity,
    entry: {
      ...importFileFields(context, row, path, patch),
      ...(row.indexerFlags === undefined || row.indexerFlags === null
        ? {}
        : { indexerFlags: row.indexerFlags }),
    },
  };
}

/**
 * Submits one manual import.
 *
 * Every file is recovered first and the command is sent once, for all of them
 * together: the applications accept a single `ManualImport` carrying many
 * files, and one command is what makes the result one job a caller can follow
 * rather than several that would have to be correlated. A file that cannot be
 * found again stops the whole submission before anything is sent, because the
 * alternative is importing a subset nobody approved.
 */
export async function submitManualImport(
  client: UpstreamClient,
  application: MediaApplication,
  files: readonly ImportFileRequest[],
  importMode: ImportMode,
  options: ImportSubmissionOptions = {},
): Promise<ImportSubmission> {
  // An application that imports by album is sent its command by the album
  // sender alone, which validates each whole album exactly as it is sent.
  if (mediaApplicationProfiles[application].importUnit !== "file") {
    throw new UnservedOperationError(application, "a file-by-file manual import");
  }
  const prepared: PreparedFile[] = [];
  const literals: string[] = [];
  for (const file of files) {
    const found = await recoverCandidateRow(client, application, file.origin, file.identity);
    if (found.status !== "ok") {
      return { status: found.status, identity: file.identity, error: found.error };
    }
    const { context, row, path } = found.recovered;
    // No episodes were selected for this file, so the row's own are what would
    // be sent, and a row that leaves one unidentified does not say what they
    // all are. A selected mapping is sent as it is, whatever this row says.
    if (file.patch.episodeIds === undefined && rowEpisodeIds(application, row) === "unidentified") {
      return {
        status: "moved",
        identity: file.identity,
        error: createToolError({
          code: "conflict",
          message: `${application}: a file now names an episode this instance does not identify`,
          application,
        }),
      };
    }
    const entry = prepareFile(context, row, path, file.patch, file.identity);
    if (file.approved !== undefined && !targets(application, entry.entry, file.approved)) {
      return {
        status: "moved",
        identity: file.identity,
        error: createToolError({
          code: "conflict",
          message: `${application}: a file now maps to something other than it was approved for`,
          application,
        }),
      };
    }
    prepared.push(entry);
    literals.push(...knownLiterals(context, row));
  }

  if (options.confirm !== undefined && !(await options.confirm())) {
    return {
      status: "withheld",
      error: createToolError({
        code: "conflict",
        message: `${application}: the import was withheld by its last check`,
        application,
      }),
    };
  }

  const body = mediaApplicationProfiles[application].importCommand(
    prepared.map((file) => file.entry),
    importMode,
  );
  const redact = literalRedaction(literals);
  options.onDispatch?.();
  const accepted = readAcceptedCommand(
    await client.post(commandRoute, body),
    application,
    commandRoute,
    client.carriesConfiguredKey,
    redact,
  );

  return {
    status: "ok",
    command: {
      upstreamId: accepted.upstreamId,
      // This project's own constant, never the instance's echo of it: the job
      // identity a caller reads is this project's vocabulary throughout.
      name: manualImportCommandName,
      observation: accepted.observation,
      message: accepted.message,
      redact,
    },
  };
}

/**
 * Whether one command entry imports into exactly the approved series or
 * movie and episodes. The entry is the very object the command will carry, so
 * what is compared is what is sent.
 */
function targets(
  application: MediaApplication,
  entry: UpstreamBody,
  approved: ImportTargets,
): boolean {
  const mediaId = entry[mediaApplicationProfiles[application].record.field];
  const episodes = Array.isArray(entry.episodeIds) ? entry.episodeIds : [];
  const sorted = (values: readonly unknown[]) =>
    JSON.stringify([...values].sort((left, right) => Number(left) - Number(right)));
  return mediaId === approved.mediaId && sorted(episodes) === sorted(approved.episodeIds);
}

/** The identities a submission carried, in the order the command lists them. */
export function submittedIdentities(files: readonly ImportFileRequest[]): readonly string[] {
  return files.map((file) => file.identity);
}
