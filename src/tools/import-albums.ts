import { observationForJob } from "../adapters/acquisition/commands.js";
import {
  type AlbumGroupRequest,
  type AlbumMemberRequest,
  readHeldTracks,
  submitAlbumImport,
  validateAlbumImport,
} from "../adapters/import/albums.js";
import { type CandidateOrigin, readMediaFolder } from "../adapters/import/candidates.js";
import { checkFreeSpaceTogether, compileCorrections } from "../adapters/import/corrections.js";
import type { ImportMode } from "../adapters/import/execute.js";
import type { MediaApplication } from "../adapters/library/model.js";
import { mediaApplicationProfiles } from "../adapters/media-application.js";
import type { PreconditionRead, ReadSetObservation } from "../state/plans.js";
import { createToolError } from "./errors.js";
import { type CandidateReferenceContext, resolveCandidateReference } from "./import-references.js";
import { projectJob } from "./jobs.js";
import type { OperationHandler, OperationInvocation } from "./operations.js";
import type { Effect, ItemOutcome } from "./results.js";

/**
 * `arr_import_execute` for an application that imports by album.
 *
 * The selection is grouped by album across every inspection its candidates
 * came from, exactly as Lidarr groups an import, and each group is held to one
 * source, one artist and one release, and every candidate the inspections
 * returned for it. The plan then runs the album adapter's validation — a fresh
 * re-scan and a reprocess of each complete group exactly as the command would
 * carry it — and reads the album's own tracks to disclose the files the import
 * replaces, and the room at each destination; the apply hands the groups to
 * {@link submitAlbumImport}, which validates them again immediately before it
 * sends the one command.
 */

const contextKind = "import-execute-albums";

/** One selected candidate, resolved. */
interface SelectedCandidate {
  readonly reference: string;
  readonly retained: CandidateReferenceContext;
}

interface AlbumPlan {
  readonly albumId: number;
  readonly mediaId: number;
  readonly releaseId: number;
  /** Tracks the import carries that the library already holds a file for. */
  readonly replaced: readonly number[];
}

export interface AlbumImportContext {
  readonly kind: typeof contextKind;
  readonly application: MediaApplication;
  readonly importMode: ImportMode;
  readonly groups: readonly AlbumGroupRequest[];
  readonly references: readonly string[];
  readonly albums: readonly AlbumPlan[];
  readonly tracked: boolean;
  readonly warnings: readonly string[];
}

export function isAlbumImportContext(value: unknown): value is AlbumImportContext {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === contextKind
  );
}

function fail(
  invocation: OperationInvocation,
  code: "invalid_input" | "conflict" | "stale_reference",
  message: string,
): PreconditionRead {
  return {
    status: "blocked",
    error: createToolError({
      code,
      message: `${invocation.application}: ${message}`,
      application: invocation.application,
    }),
  };
}

function originOf(retained: CandidateReferenceContext): CandidateOrigin {
  return {
    sourceKind: retained.sourceKind,
    queueItemId: retained.queueItemId,
    scanMediaId: retained.scanMediaId,
    seasonNumber: retained.seasonNumber,
    mediaId: retained.queueMediaId,
  };
}

/**
 * The source one candidate's file comes from: a tracked download, by the
 * digest of the download its scan read, or the library. Lidarr imports an
 * album's files under the first download any of them names — its transfer
 * policy and history included — so every file of an album must come from one.
 */
function sourceOf(retained: CandidateReferenceContext): string {
  return retained.sourceKind === "tracked_download"
    ? `download:${retained.downloadIdentity ?? String(retained.queueItemId)}`
    : "library";
}

/** A candidate whose mapping names everything an album import carries. */
type Mapped = SelectedCandidate & {
  readonly retained: CandidateReferenceContext & {
    readonly mediaId: number;
    readonly albumId: number;
    readonly releaseId: number;
    readonly trackIds: readonly number[];
    readonly groupMembers: readonly string[];
  };
};

function isMapped(candidate: SelectedCandidate): candidate is Mapped {
  const { retained } = candidate;
  return (
    retained.mediaId !== undefined &&
    retained.albumId !== undefined &&
    retained.releaseId !== undefined &&
    retained.trackIds !== undefined &&
    retained.groupMembers !== undefined
  );
}

/**
 * Validates an album import and reads what its plan has to disclose.
 *
 * The checks that need no request run first: each candidate maps its file to
 * an artist, an album, a release, and tracks, and was read from a scan whole
 * enough to know its album's group; an album's files come from one source and
 * name one artist and one release; and the selection names every candidate the
 * inspections it draws on returned for each album. Then the adapter re-scans
 * and reprocesses each complete group exactly as the command would carry it,
 * and the album's tracks, its destination, and the room there are read.
 */
export async function albumImportPreconditions(
  invocation: OperationInvocation,
  application: MediaApplication,
  tokens: readonly string[],
  importMode: ImportMode,
): Promise<PreconditionRead> {
  const warnings: string[] = [];
  const unique = [...new Set(tokens)];
  if (unique.length !== tokens.length) {
    warnings.push("a candidate was named more than once and is imported once");
  }

  const selected: Mapped[] = [];
  for (const reference of unique) {
    const resolved = resolveCandidateReference(invocation.state.references, reference, application);
    if (!resolved.ok) {
      return { status: "blocked", error: resolved.error };
    }
    const candidate = { reference, retained: resolved.value };
    if (candidate.retained.existingFileId !== undefined) {
      return fail(
        invocation,
        "invalid_input",
        "that candidate is a file the library already holds; change it through the library-file workflow rather than importing it again",
      );
    }
    if (!isMapped(candidate)) {
      return fail(
        invocation,
        "invalid_input",
        "a candidate maps its file to no artist, album, release, or tracks, or its album could not be read whole; reprocess or inspect its album again",
      );
    }
    // Two inspections of one download offer one file under two references,
    // and one file is one element of one command.
    if (selected.some((other) => other.retained.fileIdentity === candidate.retained.fileIdentity)) {
      return fail(
        invocation,
        "invalid_input",
        "the same file is named by more than one candidate; name it once",
      );
    }
    selected.push(candidate);
  }
  if (selected.length === 0) {
    return fail(invocation, "invalid_input", "name at least one candidate to import");
  }

  const albums = new Map<number, Mapped[]>();
  for (const candidate of selected) {
    albums.set(candidate.retained.albumId, [
      ...(albums.get(candidate.retained.albumId) ?? []),
      candidate,
    ]);
  }

  const groups: AlbumGroupRequest[] = [];
  const qualities = new Map<string, unknown>();
  for (const [albumId, members] of albums) {
    const distinct = (value: (member: Mapped) => unknown) =>
      new Set(members.map((member) => JSON.stringify(value(member) ?? null))).size;
    if (distinct((member) => sourceOf(member.retained)) > 1) {
      return fail(
        invocation,
        "conflict",
        "the files of one album come from more than one source — two downloads, or a download and the library — and this application would import them all under one; import each source's files on their own",
      );
    }
    if (distinct((member) => member.retained.mediaId) > 1) {
      return fail(
        invocation,
        "invalid_input",
        "the files of one album are mapped to more than one artist; reprocess the album to the one artist it belongs to",
      );
    }
    if (distinct((member) => member.retained.releaseId) > 1) {
      return fail(
        invocation,
        "invalid_input",
        "the files of one album name more than one release; reprocess the album to the one release every file should take before importing it",
      );
    }
    const named = new Set(members.map((member) => member.retained.fileIdentity));
    const omitted = new Set(
      members.flatMap((member) => member.retained.groupMembers).filter((id) => !named.has(id)),
    ).size;
    if (omitted > 0) {
      return fail(
        invocation,
        "invalid_input",
        `the selection leaves out ${String(omitted)} candidate(s) its inspections returned for one album; this application imports an album's files as one group, so name every one of them`,
      );
    }

    const requests: AlbumMemberRequest[] = [];
    for (const { retained } of members) {
      // A corrected quality is sent as the instance defines it; an uncorrected
      // one goes back exactly as the scan reported it.
      const quality = retained.groupCorrection?.quality;
      if (quality !== undefined && !qualities.has(quality)) {
        const compiled = await compileCorrections(invocation.adapter.client, application, {
          quality,
        });
        if (compiled.status !== "ok") {
          return fail(invocation, "invalid_input", compiled.reason);
        }
        qualities.set(quality, compiled.compiled.patch.quality);
      }
      requests.push({
        origin: originOf(retained),
        identity: retained.fileIdentity,
        downloadIdentity: retained.downloadIdentity,
        sizeBytes: retained.sizeBytes,
        patch: {
          mediaId: retained.mediaId,
          albumId,
          releaseId: retained.releaseId,
          trackIds: retained.trackIds,
          quality: quality === undefined ? undefined : qualities.get(quality),
          releaseGroup: retained.groupCorrection?.releaseGroup,
        },
      });
    }
    groups.push({ albumId, members: requests });
  }

  const validation = await validateAlbumImport(invocation.adapter.client, application, groups);
  if (validation.status !== "ok") {
    return { status: "blocked", error: validation.error };
  }
  // Every field of every command row, as this validation built it: the read
  // set compares them between plan and apply, and the sender immediately
  // before its command, so the rows imported are the rows validated.
  const digests = new Map(validation.members.map((member) => [member.identity, member.digest]));
  const validated = groups.map((group) => ({
    ...group,
    members: group.members.map((member) => ({ ...member, element: digests.get(member.identity) })),
  }));

  const plans: AlbumPlan[] = [];
  for (const [albumId, members] of albums) {
    const held = await readHeldTracks(invocation.adapter.client, application, albumId);
    const carried = members.flatMap((member) => member.retained.trackIds);
    const [first] = members;
    if (first !== undefined) {
      plans.push({
        albumId,
        mediaId: first.retained.mediaId,
        releaseId: first.retained.releaseId,
        replaced: [...new Set(carried.filter((track) => held.has(track)))].sort((a, b) => a - b),
      });
    }
  }

  const room = await checkRoom(invocation, application, selected);
  if (room !== undefined) {
    return room;
  }

  const context: AlbumImportContext = {
    kind: contextKind,
    application,
    importMode,
    groups: validated,
    references: selected.map((candidate) => candidate.reference),
    albums: plans,
    tracked: selected.some((candidate) => candidate.retained.sourceKind === "tracked_download"),
    warnings,
  };
  return {
    status: "ok",
    validated: context,
    warnings,
    observations: observationsFor(selected, plans, digests),
  };
}

/**
 * Whether the artist folders the import writes into have room for its files
 * together, summed per mount: two artists' folders on one filesystem share its
 * free space.
 */
async function checkRoom(
  invocation: OperationInvocation,
  application: MediaApplication,
  selected: readonly Mapped[],
): Promise<PreconditionRead | undefined> {
  const totals = new Map<number, number>();
  for (const { retained } of selected) {
    if (retained.sizeBytes === undefined) {
      return fail(
        invocation,
        "conflict",
        "this application reports no size for one of these files, so there is no evidence they fit together",
      );
    }
    totals.set(retained.mediaId, (totals.get(retained.mediaId) ?? 0) + retained.sizeBytes);
  }
  const demands: { destination: string; bytes: number }[] = [];
  for (const [mediaId, bytes] of totals) {
    const destination = await readMediaFolder(invocation.adapter.client, application, mediaId);
    if (destination === undefined) {
      return fail(
        invocation,
        "conflict",
        "this application reports no folder for that candidate's artist, so there is no destination to check",
      );
    }
    demands.push({ destination, bytes });
  }
  const space = await checkFreeSpaceTogether(invocation.adapter.client, application, demands);
  if (space.status === "sufficient") {
    return undefined;
  }
  return fail(
    invocation,
    "conflict",
    space.status === "insufficient"
      ? "the destination does not have room for these files together; import fewer albums or free space"
      : "this application did not report free space for the destination, so there is no evidence these files fit",
  );
}

/**
 * What an album import depends on: every field of each command row as the
 * scan and the mapping build it, each file's mapping and source as its
 * reference holds it, and the tracks of each album the library already holds,
 * because the plan discloses the files the import replaces.
 */
function observationsFor(
  selected: readonly Mapped[],
  plans: readonly AlbumPlan[],
  rows: ReadonlyMap<string, string>,
): readonly ReadSetObservation[] {
  return [
    ...[...rows].map(([identity, digest]) => ({ key: `row:${identity}`, value: digest })),
    ...selected.map(({ retained }) => ({
      key: `candidate:${retained.fileIdentity}`,
      value: {
        importable: retained.importable,
        media: retained.mediaId,
        album: retained.albumId,
        release: retained.releaseId,
        tracks: retained.trackIds,
        correction: retained.groupCorrection ?? null,
        source: sourceOf(retained),
      },
    })),
    ...plans.map((plan) => ({ key: `replaced:${String(plan.albumId)}`, value: plan.replaced })),
  ];
}

/**
 * Every effect an album import may have that its request does not name: the
 * album's selected release may switch to the one the files are mapped to; the
 * application may rewrite the files' tags, according to its own settings; each
 * track the library already holds a file for has that file replaced; and a
 * tracked download may be consumed.
 */
function effectsFor(context: AlbumImportContext): readonly Effect[] {
  const application = context.application;
  const recordKind = mediaApplicationProfiles[application].record.kind;
  const files = context.groups.reduce((total, group) => total + group.members.length, 0);
  const effects: Effect[] = [
    {
      application,
      severity: "destructive",
      summary: `imports ${String(files)} file(s) of ${String(context.albums.length)} album(s) into the library, which moves or copies them on the application's filesystem`,
    },
  ];
  for (const album of context.albums) {
    effects.push({
      application,
      severity: "consequential",
      summary: `album ${String(album.albumId)} of ${recordKind} ${String(album.mediaId)} may switch its selected release to release ${String(album.releaseId)}, the one these files are mapped to`,
    });
    if (album.replaced.length > 0) {
      effects.push({
        application,
        severity: "destructive",
        summary: `replaces the file the library already holds for track(s) ${album.replaced.join(", ")} of album ${String(album.albumId)}`,
      });
    }
  }
  effects.push({
    application,
    severity: "consequential",
    summary:
      "the application may rewrite the imported files' audio tags, according to its own settings",
  });
  if (context.importMode !== "copy" && context.tracked) {
    effects.push({
      application,
      severity: "destructive",
      summary:
        "at least one of these files came from a tracked download, and this import mode may consume the source rather than leave it in place",
    });
  }
  return effects;
}

/** Plans or applies a validated album import. */
export const albumImportHandler = async (
  invocation: OperationInvocation,
  context: AlbumImportContext,
): Promise<Awaited<ReturnType<OperationHandler>>> => {
  const effects = effectsFor(context);
  if (invocation.mode === "plan") {
    const items: readonly ItemOutcome[] = context.references.map((reference) => ({
      reference,
      status: "ok",
      warnings: [],
    }));
    return {
      status: "ok",
      plan: { requestedEffects: effects, predictedEffects: [], warnings: context.warnings },
      items,
    };
  }

  const submission = await submitAlbumImport(
    invocation.adapter.client,
    context.application,
    context.groups,
    context.importMode,
  );
  if (submission.status !== "ok") {
    // Nothing was sent: every refusal happens before the command is built.
    return { status: "error", error: submission.error };
  }

  const record = invocation.state.jobs.project({
    application: context.application,
    command: { name: submission.command.name, upstreamId: submission.command.upstreamId },
    observation: observationForJob(submission.command.observation, submission.command.message),
    cancellation: { supported: false },
  });
  return {
    status: "ok",
    data: {
      job: projectJob(record),
      files: context.references.map((reference) => ({ reference })),
      importMode: context.importMode,
    },
    effects,
    job: record.reference,
    warnings: [
      ...context.warnings,
      ...(submission.command.observation.warnings ?? []),
      "this application reports one outcome for the whole import rather than one per file, so the job's result covers every file together",
    ],
  };
};
