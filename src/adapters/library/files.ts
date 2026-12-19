import { z } from "zod";
import type { UpstreamBody, UpstreamClient, UpstreamQuery } from "../../http/client.js";
import { UpstreamError } from "../../http/errors.js";
import { kindFacts, kindOwners, mediaApplicationProfiles } from "../media-application.js";
import { UnservedOperationError } from "../unserved.js";
import type { ResourceRewrite, UpstreamResource } from "./changes.js";
import {
  type MediaApplication,
  type MediaFileKind,
  type MediaRecordKind,
  mediaApplications,
  mediaFileKinds,
} from "./model.js";
import {
  count,
  optionalUpstreamId,
  parseUpstream,
  text,
  upstreamId,
  upstreamText,
  verbatim,
} from "./parse.js";

/**
 * The Sonarr, Radarr, and Lidarr file and path write adapters.
 *
 * These are the operations that touch the filesystem rather than the database,
 * so three rules hold on top of the ones the record adapters already keep.
 *
 * Nothing here decides whether a mutation may run: the tool layer resolves
 * references, groups a selection into what upstream can process safely, and
 * reads current state, and this module is reached only once it has.
 *
 * A file edit is a read-modify-write over the resource the instance returned,
 * for the same reason a record edit is — these APIs replace a whole resource,
 * and a payload assembled here would erase the fields this project does not
 * model.
 *
 * And a rename or a move runs as a *named* command from the allowlist below,
 * never as a name a caller or a payload supplied. The allowlist is what keeps
 * the command endpoint — which can start anything an instance knows how to do —
 * reachable for exactly two workflows and nothing else.
 */

/**
 * Which application models which file kind, derived from the file kind each
 * application's profile names rather than probed.
 */
export const fileApplications: Readonly<Record<MediaFileKind, MediaApplication>> = kindOwners(
  mediaFileKinds,
  (profile) => [profile.file.kind],
);

/** The route each file kind is read, edited, and deleted on, as its owner names it. */
const fileRoutes: Readonly<Record<MediaFileKind, string>> = kindFacts(
  fileApplications,
  (profile) => profile.file.route,
);

/**
 * The record a file hangs off.
 *
 * A bulk file operation is grouped by this, because it is the boundary upstream
 * itself organizes files by: the file endpoints are asked about one series,
 * one movie, or one album, and a request that spanned two of them would ask a
 * handler for something it has no single answer to.
 */
export const fileParentKinds: Readonly<Record<MediaFileKind, MediaRecordKind>> = kindFacts(
  fileApplications,
  (profile) => profile.file.parent.kind,
);

const qualityWrapperSchema = z.looseObject({
  quality: z.looseObject({ id: optionalUpstreamId, name: upstreamText }).nullish(),
});

/**
 * One upstream media file, kept whole.
 *
 * Only the fields a mutation reads are modelled — the parent it belongs to, the
 * path it is at, and the metadata an edit replaces. Everything else travels
 * back to the instance exactly as it arrived, which is what a loose object is
 * for.
 */
const fileResourceSchema = z.looseObject({
  id: upstreamId,
  seriesId: optionalUpstreamId,
  movieId: optionalUpstreamId,
  artistId: optionalUpstreamId,
  albumId: optionalUpstreamId,
  seasonNumber: optionalUpstreamId,
  path: upstreamText,
  relativePath: upstreamText,
  releaseGroup: upstreamText,
  quality: qualityWrapperSchema.nullish(),
  languages: z.array(z.looseObject({ id: optionalUpstreamId, name: upstreamText })).nullish(),
});

export type FileResource = z.infer<typeof fileResourceSchema>;

/**
 * What a file deletion depends on, and nothing else: the file, where it is,
 * and the record the application groups its file deletions by. Every other
 * field is ignored rather than validated, so one it does not read, malformed,
 * cannot stop it, as the architecture's field-shape tolerance requires.
 */
function deletionFileSchema(application: MediaApplication): z.ZodType<DeletionFile> {
  const parent = mediaApplicationProfiles[application].file.parent.field;
  // Typed by hand: the parent's field is named by the profile, so the schema's
  // own inference cannot know it.
  return z.looseObject({
    id: upstreamId,
    path: upstreamText,
    [parent]: optionalUpstreamId,
  }) as unknown as z.ZodType<DeletionFile>;
}

export interface DeletionFile {
  readonly id: number;
  readonly path?: string | null | undefined;
  readonly [field: string]: unknown;
}

export function fileResourcePath(kind: MediaFileKind, id: number): string {
  return `${fileRoutes[kind]}/${id}`;
}

export async function readFileResource(
  client: UpstreamClient,
  application: MediaApplication,
  kind: MediaFileKind,
  id: number,
): Promise<FileResource> {
  return parseFileResource(await client.get(fileResourcePath(kind, id)), application, kind, id);
}

/** One file's answer, read as a file the way {@link readFileResource} reads it. */
export function parseFileResource(
  body: unknown,
  application: MediaApplication,
  kind: MediaFileKind,
  id: number,
): FileResource {
  return parseUpstream(fileResourceSchema, body, application, fileResourcePath(kind, id));
}

/** One file's answer, read only for what deleting it depends on. */
export function parseDeletionFile(
  body: unknown,
  application: MediaApplication,
  kind: MediaFileKind,
  id: number,
): DeletionFile {
  return parseUpstream(
    deletionFileSchema(application),
    body,
    application,
    fileResourcePath(kind, id),
  );
}

/**
 * The files the library holds under one record of the level files are grouped
 * by — a Lidarr album's track files — read bounded by naming that record.
 */
export async function readParentFiles(
  client: UpstreamClient,
  application: MediaApplication,
  parentId: number,
): Promise<readonly DeletionFile[]> {
  const profile = mediaApplicationProfiles[application];
  const route = profile.file.route;
  const body = await client.get(route, { [profile.file.parent.field]: parentId });
  return parseUpstream(z.array(deletionFileSchema(application)), body, application, route);
}

/**
 * The library record one file belongs to, as the instance itself reports it.
 *
 * It is read from the file rather than carried on the reference, so a file that
 * was moved to another record between the query that published it and the call
 * that names it groups under where it actually is now. It is read from any
 * answer, even one whose other fields cannot be read as a file.
 */
export function fileParentId(kind: MediaFileKind, resource: unknown): number | undefined {
  if (typeof resource !== "object" || resource === null) {
    return undefined;
  }
  const parent = mediaApplicationProfiles[fileApplications[kind]].file.parent.field;
  const value = (resource as Readonly<Record<string, unknown>>)[parent];
  // An identifier, as the record schemas read one: anything else names no parent.
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Deletes one media file, and with it the data on disk it stands for. */
export function deleteFileResource(
  client: UpstreamClient,
  kind: MediaFileKind,
  id: number,
): Promise<unknown> {
  return client.delete(fileResourcePath(kind, id));
}

/**
 * What one file mutation depends on, and so what its read set observes.
 *
 * The distinction is load-bearing rather than tidy. A read set that observes
 * more than the mutation depends on does not make a plan safer — it makes it go
 * stale for reasons the plan never disclosed, and a caller who is told a
 * deletion plan expired because someone corrected a release group learns to
 * re-plan reflexively rather than to read why.
 */
export type FileDependency =
  /**
   * A deletion: the file is still that file, under the parent it was grouped
   * by, and, where the profile says so, at the path whose data it removes.
   */
  | "identity"
  /** A metadata edit: every field it may rewrite, because it compares them. */
  | "metadata";

/**
 * The state one file's read set is built from, for the mutation about to run.
 *
 * Everything that mutation depends on is listed, and nothing else is. The parts
 * are named in a fixed order authored here.
 */
export function fileState(
  kind: MediaFileKind,
  resource: FileResource,
  depends: FileDependency,
): Readonly<Record<string, unknown>> {
  const identity = {
    id: resource.id,
    parent: fileParentId(kind, resource),
  };
  const observesPath = mediaApplicationProfiles[fileApplications[kind]].deletionObservesPath;
  return depends === "identity"
    ? observesPath
      ? // As written: a trailing space is a different name on disk.
        { ...identity, path: resource.path ?? undefined }
      : identity
    : {
        ...identity,
        seasonNumber: count(resource.seasonNumber),
        relativePath: text(resource.relativePath),
        quality: text(resource.quality?.quality?.name),
        languages: fileLanguageIds(resource),
        releaseGroup: text(resource.releaseGroup),
      };
}

/** The language identifiers a file currently carries, in the order it lists them. */
function fileLanguageIds(resource: FileResource): readonly (number | undefined)[] | undefined {
  const languages = resource.languages;
  return Array.isArray(languages) ? languages.map((language) => count(language.id)) : undefined;
}

/** One value an instance offers for a field a file edit can set. */
export interface NamedOption {
  readonly id: number;
  readonly name: string;
  /**
   * The upstream object this option was read from, sent back verbatim when the
   * edit writes it. A quality is a nested object with a source and a resolution
   * the instance decides, so rebuilding one from a name would write a quality
   * the instance did not describe that way.
   */
  readonly resource: UpstreamResource;
}

const qualityDefinitionSchema = z.looseObject({
  quality: z.looseObject({ id: upstreamId, name: upstreamText }).nullish(),
});

const languageSchema = z.looseObject({ id: upstreamId, name: upstreamText });

/**
 * The qualities this instance actually defines.
 *
 * A file edit names a quality in the caller's own words, and this is what turns
 * that word into the instance's own object. Reading the list is also the
 * validation: a name the instance does not define is refused rather than
 * written as a quality nothing will recognize.
 */
export async function readQualityOptions(
  client: UpstreamClient,
  application: MediaApplication,
): Promise<readonly NamedOption[]> {
  const route = "qualitydefinition";
  const definitions = parseUpstream(
    z.array(qualityDefinitionSchema),
    await client.get(route),
    application,
    route,
  );
  return definitions.flatMap((definition) => {
    const quality = definition.quality;
    const name = text(quality?.name);
    return quality === null || quality === undefined || name === undefined
      ? []
      : [{ id: quality.id, name, resource: quality }];
  });
}

/** The languages this instance defines, read and validated the same way. */
export async function readLanguageOptions(
  client: UpstreamClient,
  application: MediaApplication,
): Promise<readonly NamedOption[]> {
  const route = "language";
  const languages = parseUpstream(
    z.array(languageSchema),
    await client.get(route),
    application,
    route,
  );
  return languages.flatMap((language) => {
    const name = text(language.name);
    return name === undefined ? [] : [{ id: language.id, name, resource: language }];
  });
}

/**
 * Finds the option one caller-supplied name stands for.
 *
 * The comparison is case-insensitive and trimmed, because a caller writing
 * "bluray-1080p" means the quality the instance spells `Bluray-1080p`. It is
 * still an exact name match: nothing here guesses a nearest value, so an
 * unrecognized name is reported rather than silently resolved to something
 * adjacent.
 */
export function matchOption(
  options: readonly NamedOption[],
  name: string,
): NamedOption | undefined {
  const wanted = name.trim().toLowerCase();
  return options.find((option) => option.name.trim().toLowerCase() === wanted);
}

/** The typed edits one file-metadata mutation may carry, already validated. */
export interface FileChanges {
  readonly quality?: NamedOption | undefined;
  readonly languages?: readonly NamedOption[] | undefined;
  readonly releaseGroup?: string | undefined;
}

function sameLanguages(resource: FileResource, wanted: readonly NamedOption[]): boolean {
  const current = fileLanguageIds(resource);
  if (current === undefined || current.length !== wanted.length) {
    return false;
  }
  return wanted.every((option, index) => current[index] === option.id);
}

/**
 * Writes the typed changes over the file resource the instance returned.
 *
 * A field the intent did not name is not touched, and the answer says whether
 * anything actually differs — a file already carrying the requested quality is
 * worth reporting as such rather than sending an identical resource back and
 * calling it a change. The quality wrapper keeps its existing revision, because
 * a revision describes the release the file came from and is not what a
 * metadata correction is changing.
 */
export function rewriteFileResource(resource: FileResource, changes: FileChanges): ResourceRewrite {
  const rewritten: UpstreamResource = { ...resource };
  let changed = false;

  if (changes.quality !== undefined) {
    const current = resource.quality;
    if (count(current?.quality?.id) !== changes.quality.id) {
      changed = true;
    }
    rewritten.quality = { ...(current ?? {}), quality: changes.quality.resource };
  }
  if (changes.languages !== undefined) {
    if (!sameLanguages(resource, changes.languages)) {
      changed = true;
    }
    rewritten.languages = changes.languages.map((option) => option.resource);
  }
  if (changes.releaseGroup !== undefined) {
    if (text(resource.releaseGroup) !== changes.releaseGroup) {
      changed = true;
    }
    rewritten.releaseGroup = changes.releaseGroup;
  }

  return { status: "ok", changed, resource: rewritten };
}

/** The follow-on removals a record deletion may explicitly request. */
export interface DeletionChoices {
  readonly deleteFiles: boolean;
  readonly addImportListExclusion: boolean;
}

/**
 * The query one record deletion is sent with.
 *
 * Both applications offer the same two choices under different names, so the
 * spelling is translated by each application's profile rather than assumed to
 * be shared. Both parameters are always sent explicitly, including when they
 * are false: leaving one out would let an instance's own default decide
 * something this server requires the caller to have decided.
 */
export function recordDeletionQuery(
  application: MediaApplication,
  choices: DeletionChoices,
): UpstreamQuery {
  return mediaApplicationProfiles[application].deletionQuery(choices);
}

/** Removes one library record, with whatever the query explicitly asked for. */
export function deleteRecordResource(
  client: UpstreamClient,
  path: string,
  query: UpstreamQuery,
): Promise<unknown> {
  return client.delete(path, query);
}

/**
 * Every media application's file-count field, in the order the set is declared.
 *
 * A deletion's read set is a fingerprint, not a choice of one application's
 * field: it observes the first count a record reports under any of these names,
 * which is application-independent and hashes exactly what it always has. A
 * record that reports a count under another application's name is a record
 * whose data changed, and a plan that disclosed destroying it must notice.
 */
const fileCountFields: readonly string[] = mediaApplications.map(
  (application) => mediaApplicationProfiles[application].record.fileCount,
);

/**
 * The state a deletion's read set is built from.
 *
 * Which record is removed is settled by the reference, not by this: what is
 * observed is that the record is still there to remove. A title, a path, or a
 * profile is deliberately not observed — none of them is disclosed by a
 * deletion plan, and all of them move on a live instance for reasons that have
 * nothing to do with the deletion.
 *
 * How much data goes with it is observed only when the caller asked for the
 * files too. Then it is the scope of what the plan disclosed destroying, and a
 * record that grew files since must not be taken silently; when the files stay
 * on disk, the same numbers are just an instance doing its job. Where the
 * application's profile says so, the record's path is observed with them, so a
 * record re-pointed at another folder does not have that folder's files taken.
 */
export function recordDeletionState(
  resource: UpstreamResource,
  choices: DeletionChoices,
  application?: MediaApplication,
): Readonly<Record<string, unknown>> {
  if (!choices.deleteFiles) {
    return { id: resource.id };
  }
  const statistics =
    typeof resource.statistics === "object" &&
    resource.statistics !== null &&
    !Array.isArray(resource.statistics)
      ? (resource.statistics as Record<string, unknown>)
      : undefined;
  return {
    id: resource.id,
    hasFile: resource.hasFile,
    // A field the record does not carry never replaces a null one it does, so
    // an application added to the list leaves what a record of the others
    // hashes unchanged.
    fileCount: fileCountFields.reduce<unknown>(
      (found, field) =>
        found ?? (statistics !== undefined && field in statistics ? statistics[field] : found),
      undefined,
    ),
    sizeOnDisk: statistics?.sizeOnDisk,
    ...(application !== undefined && mediaApplicationProfiles[application].deletionObservesPath
      ? { path: resource.path }
      : {}),
  };
}

/** What a path mutation depends on, and so what its read set observes. */
export type PathDependency =
  /**
   * A rename: which record it is, and nothing about where that record sits. The
   * proposals are fingerprinted beside this and are relative to the record's own
   * folder, so a record that moved still renames the same files the same way.
   */
  | "record"
  /** A move: that, and where the record is now, which is the path it sends. */
  | "location";

/**
 * The state a rename or a move depends on, and discloses.
 *
 * Deliberately narrower than the state a metadata edit depends on. Monitoring,
 * tags, a profile, and the root folder a record is filed under are all absent:
 * neither workflow sends any of them and neither plan discloses one, so
 * observing them would only make a valid plan expire because something
 * unrelated moved, and a caller would learn to re-plan rather than to read why.
 *
 * The title is here even though neither request sends it, because both plans
 * quote it — "rename 3 file(s) of “X”", "move the files of “X”" — and a plan
 * must not be applied to a record that has since become a different one than
 * the plan described. That is the same rule the add intent keeps for the
 * candidate title it discloses: a read set observes what its plan disclosed,
 * not only what its payload carries.
 */
export function recordPathState(
  resource: UpstreamResource,
  depends: PathDependency,
): Readonly<Record<string, unknown>> {
  const disclosed = { id: resource.id, title: recordTitle(resource) };
  return depends === "record" ? disclosed : { ...disclosed, path: resource.path };
}

/**
 * The name a plan quotes a record by: a series, a movie, or an album is
 * titled, and an artist is named.
 */
export function recordTitle(resource: UpstreamResource): string | undefined {
  const title = resource.title ?? resource.artistName;
  return typeof title === "string" ? title : undefined;
}

/**
 * The title a rename preview is read for. A season narrows it to one season,
 * and a record below the title — a Lidarr album — to that record.
 */
export interface RenameTarget {
  readonly kind: MediaRecordKind;
  readonly id: number;
  readonly seasonNumber?: number | undefined;
  readonly childId?: number | undefined;
}

/** One file the instance proposes to rename, and where it proposes to put it. */
export interface RenameProposal {
  readonly fileId: number;
  readonly existingPath?: string | undefined;
  readonly newPath?: string | undefined;
}

const renameProposalSchema = z.looseObject({
  episodeFileId: optionalUpstreamId,
  movieFileId: optionalUpstreamId,
  trackFileId: optionalUpstreamId,
  existingPath: upstreamText,
  newPath: upstreamText,
});

/**
 * Reads what the instance would rename, without renaming anything.
 *
 * This is the preview, and it is also the whole of what an apply then acts on:
 * the file identifiers the command is given come from here, so a rename can
 * never reach a file the preview did not name. Only proposals carrying a real
 * file identifier are kept — one without it names nothing that could be
 * renamed.
 */
export async function readRenameProposals(
  client: UpstreamClient,
  application: MediaApplication,
  target: RenameTarget,
): Promise<readonly RenameProposal[]> {
  const route = "rename";
  const profile = mediaApplicationProfiles[application];
  const query = profile.renameQuery(target);
  const proposals = parseUpstream(
    z.array(renameProposalSchema),
    await client.get(route, query),
    application,
    route,
  );

  // As written where the profile says so: a trailing space is a different
  // name on disk, and the plan discloses and fingerprints exactly these paths.
  const path = profile.renamePathsAsWritten ? verbatim : text;
  return proposals.flatMap((proposal) => {
    const fileId = count(proposal[profile.file.field]);
    if (fileId === undefined || fileId <= 0) {
      return [];
    }
    const existingPath = path(proposal.existingPath);
    const newPath = path(proposal.newPath);
    // A rename the plan discloses by its paths cannot be disclosed without
    // them, so a preview naming a file without both is refused whole.
    if (profile.renamePathsAsWritten && (existingPath === undefined || newPath === undefined)) {
      throw new UpstreamError("unexpected-response", { application, operation: route });
    }
    return [{ fileId, existingPath, newPath }];
  });
}

/** The two normalized workflows this module may start a command for. */
export const commandWorkflows = ["rename_files", "move_record"] as const;

export type CommandWorkflow = (typeof commandWorkflows)[number];

/**
 * The upstream command this server is allowed to start for one workflow.
 *
 * The command endpoint accepts any command an instance knows, so nothing but
 * the allowlist in each application's profile decides which ones are
 * reachable. A workflow names a normalized intent and the allowlist names the
 * one command it may become — there is no passthrough, no caller-supplied name,
 * and no default, so a command this project has not deliberately allowed
 * cannot be started through it.
 */
export function upstreamCommandName(
  application: MediaApplication,
  workflow: CommandWorkflow,
): string {
  const commands = mediaApplicationProfiles[application].commands;
  if (commands === null) {
    throw new UnservedOperationError(application, "starting a command");
  }
  return commands[workflow];
}

/** Names every command this server can start, so a test can hold it to the set. */
export function allowedCommandNames(application: MediaApplication): readonly string[] {
  return mediaApplicationProfiles[application].commands === null
    ? []
    : commandWorkflows.map((workflow) => upstreamCommandName(application, workflow));
}

/** The rename command's payload: one parent record and the files to rename. */
export function renameCommandPayload(
  application: MediaApplication,
  parentId: number,
  fileIds: readonly number[],
): UpstreamBody {
  return mediaApplicationProfiles[application].bulkFileBody(parentId, fileIds);
}

export interface MoveRequest {
  readonly recordId: number;
  /** Where the record's files are now, as the instance itself reports it. */
  readonly sourcePath: string;
  /**
   * Where they are to end up: the record's own folder under a root folder from
   * the instance's own list. Composed by `relocatePath`, which is also what a
   * root-folder edit re-points a record with, so the two agree by construction.
   */
  readonly destinationPath: string;
}

/**
 * The move command's payload. Neither path is composed from caller input.
 *
 * One record moves per command, so the identifier is the singular one and the
 * destination is the record's own resulting path rather than a root folder for
 * the application to distribute several records under. That is the form this
 * server can state exactly: it already knows the one folder that moves and
 * where it lands, so nothing is left for the instance to derive.
 */
export function moveCommandPayload(
  application: MediaApplication,
  request: MoveRequest,
): UpstreamBody {
  return mediaApplicationProfiles[application].moveBody(request);
}

/**
 * One accepted command, as the instance echoed it back.
 *
 * The echoed `name` is deliberately not modelled. It is unvalidated upstream
 * text, and the job projection built from this is published — so retaining it
 * would carry whatever an instance chose to answer with into a tool result,
 * through a boundary that otherwise lets nothing but this project's own
 * allowlisted vocabulary out. The name this server sent is already known here
 * and is the one that is kept.
 */
const commandSchema = z.looseObject({
  id: upstreamId,
  status: upstreamText,
  state: upstreamText,
});

/** One accepted command, as the instance acknowledged it. */
export interface CommandAcceptance {
  readonly upstreamId: number;
  /** The allowlisted name this server sent, never the one upstream echoed. */
  readonly name: string;
  readonly state?: string | undefined;
}

/**
 * Starts one allowlisted command and confirms what came back.
 *
 * The command name is written over the payload rather than under it, so the
 * allowlisted name is the one that is sent whatever the payload happens to
 * carry. As with a create, an empty answer is reported as unconfirmed rather
 * than as a failure: the request was sent and may well have been accepted.
 */
export async function startCommand(
  client: UpstreamClient,
  application: MediaApplication,
  workflow: CommandWorkflow,
  payload: UpstreamBody,
): Promise<CommandAcceptance | undefined> {
  const route = "command";
  const name = upstreamCommandName(application, workflow);
  const body = await client.post(route, { ...payload, name });
  if (body === undefined) {
    return undefined;
  }
  const accepted = parseUpstream(commandSchema, body, application, route);
  if (accepted.id <= 0) {
    return undefined;
  }
  return {
    upstreamId: accepted.id,
    name,
    state: text(accepted.status) ?? text(accepted.state),
  };
}
