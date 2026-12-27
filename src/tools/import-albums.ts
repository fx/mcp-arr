import { observationForJob } from "../adapters/acquisition/commands.js";
import {
  type AlbumGroupRequest,
  type AlbumMemberRequest,
  heldKey,
  importByHandRemediation,
  maxAlbumReleases,
  otherArtist,
  readHeldTracks,
  sourcePathRemediation,
  submitAlbumImport,
  unlistedRelease,
  unstatedTracks,
  validateAlbumImport,
} from "../adapters/import/albums.js";
import { type CandidateOrigin, readMediaFolder } from "../adapters/import/candidates.js";
import { checkFreeSpaceTogether, compileCorrections } from "../adapters/import/corrections.js";
import type { ImportMode } from "../adapters/import/execute.js";
import type { MediaApplication } from "../adapters/library/model.js";
import { mediaApplicationProfiles } from "../adapters/media-application.js";
import { folderTarget } from "../state/download-claims.js";
import type { PreconditionRead, ReadSetObservation } from "../state/plans.js";
import { createToolError, toolErrorForThrown, toolErrorProvesNoEffect } from "./errors.js";
import { type CandidateReferenceContext, resolveCandidateReference } from "./import-references.js";
import { operatorConflict } from "./import-refusals.js";
import { projectJob } from "./jobs.js";
import {
  albumRestartRemediation,
  importDeletionAdvice,
  importFileTargets,
  importSourceTargets,
  reserveImportTarget,
  sourceBarriers,
} from "./media/downloads.js";
import { kindProfiles } from "./media/kinds.js";
import type { OperationHandler, OperationInvocation } from "./operations.js";
import type { Effect, ItemOutcome } from "./results.js";
import { maxBulkItems } from "./schemas/common.js";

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
  /** Every track backed by a file the import replaces, ascending. */
  readonly replaced: readonly number[];
  /** The release the album has selected, and its held tracks where the import switches it. */
  readonly selected: number;
  readonly switched: readonly number[];
  /** The held-track reading, as the read set and the sender compare it. */
  readonly held: string;
}

export interface AlbumImportContext {
  readonly kind: typeof contextKind;
  readonly application: MediaApplication;
  readonly importMode: ImportMode;
  readonly group: AlbumGroupRequest;
  readonly sourceFiles: readonly string[] | undefined;
  readonly references: readonly string[];
  readonly album: AlbumPlan;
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
  remediation?: string,
): PreconditionRead {
  return {
    status: "blocked",
    error: createToolError({
      code,
      message: `${invocation.application}: ${message}`,
      application: invocation.application,
      remediation,
    }),
  };
}

/** Refuses an album that no tool of this server can import. */
function failByHand(
  invocation: OperationInvocation,
  code: "invalid_input" | "conflict",
  message: string,
): PreconditionRead {
  return {
    status: "blocked",
    error: {
      ...createToolError({
        code,
        message: `${invocation.application}: ${message}`,
        application: invocation.application,
        remediation: importByHandRemediation,
      }),
      recoverable: false,
    },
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
    warnings.push("a candidate was named more than once and counts once");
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
    if (candidate.retained.importable === false) {
      return fail(
        invocation,
        "invalid_input",
        "that candidate was not importable when it was inspected; inspect or reprocess its album again before importing it",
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
        sourcePathRemediation,
      );
    }
    selected.push(candidate);
  }
  if (selected.length === 0) {
    return fail(invocation, "invalid_input", "name at least one candidate to import");
  }

  // One album per import: Lidarr judges and imports by album, and an import
  // is validated, disclosed, and reported as the one group it is.
  const [first] = selected;
  if (first === undefined) {
    return fail(invocation, "invalid_input", "name at least one candidate to import");
  }
  const albumId = first.retained.albumId;
  if (selected.some((member) => member.retained.albumId !== albumId)) {
    return fail(
      invocation,
      "invalid_input",
      "these candidates name more than one album; this application imports one album at a time, so import each album on its own",
    );
  }
  const distinct = (value: (member: Mapped) => unknown) =>
    new Set(selected.map((member) => JSON.stringify(value(member) ?? null))).size;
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
  // Every row of the album is sent under the one correction its group was
  // reprocessed with, so candidates corrected apart — or a corrected one
  // beside one never corrected — have no one correction to be sent under.
  if (distinct((member) => member.retained.groupCorrection) > 1) {
    return fail(
      invocation,
      "invalid_input",
      "these candidates carry different corrections of one album; reprocess the album once with the one correction it should take, and import the candidates that reprocess returns",
    );
  }
  if (distinct((member) => member.retained.releaseId) > 1) {
    return fail(
      invocation,
      "invalid_input",
      "the files of one album name more than one release; reprocess the album to the one release every file should take before importing it",
    );
  }
  const inspected = new Set(selected.flatMap((member) => member.retained.groupMembers));
  if (inspected.size > maxBulkItems) {
    return failByHand(
      invocation,
      "invalid_input",
      `this album has more than ${String(maxBulkItems)} files, more than one import can name; it cannot be imported through this tool, so import it from the application itself`,
    );
  }
  const named = new Set(selected.map((member) => member.retained.fileIdentity));
  const omitted = [...inspected].filter((identity) => !named.has(identity)).length;
  if (omitted > 0) {
    return fail(
      invocation,
      "invalid_input",
      `the selection leaves out ${String(omitted)} candidate(s) its inspections returned for this album; this application imports an album's files as one group, so name every one of them`,
    );
  }

  // A corrected quality is sent as the instance defines it; an uncorrected
  // one goes back exactly as the scan reported it.
  const corrected = first.retained.groupCorrection?.quality;
  let quality: unknown;
  if (corrected !== undefined) {
    const compiled = await compileCorrections(invocation.adapter.client, application, {
      quality: corrected,
    });
    if (compiled.status !== "ok") {
      return fail(invocation, "invalid_input", compiled.reason);
    }
    quality = compiled.compiled.patch.quality;
  }
  const requests: AlbumMemberRequest[] = selected.map(({ retained }) => ({
    origin: originOf(retained),
    identity: retained.fileIdentity,
    downloadIdentity: retained.downloadIdentity,
    sizeBytes: retained.sizeBytes,
    inspected: retained.selected,
    revision: retained.revision,
    patch: {
      mediaId: retained.mediaId,
      albumId,
      releaseId: retained.releaseId,
      trackIds: retained.trackIds,
      quality,
      releaseGroup: retained.groupCorrection?.releaseGroup,
    },
  }));

  const validation = await validateAlbumImport(invocation.adapter.client, application, [
    { albumId, members: requests },
  ]);
  if (validation.status !== "ok") {
    return { status: "blocked", error: validation.error };
  }
  // Every field of every command row, as this validation built it: the read
  // set compares them between plan and apply, and the sender immediately
  // before its command, so the rows imported are the rows validated.
  const digests = new Map(validation.members.map((member) => [member.identity, member.digest]));
  const group: AlbumGroupRequest = {
    albumId,
    members: requests.map((member) => ({ ...member, element: digests.get(member.identity) })),
  };

  // Every track backed by a file the import replaces: the held tracks it
  // carries, and every other track their files back.
  const read = await readHeldTracks(
    invocation.adapter.client,
    application,
    albumId,
    first.retained.mediaId,
    first.retained.releaseId,
    selected.flatMap((member) => member.retained.trackIds),
  );
  if (read.status === "too_many_releases") {
    return failByHand(
      invocation,
      "conflict",
      `this album has too many releases (more than ${String(maxAlbumReleases)}) to establish which files the import replaces; import it from the application itself`,
    );
  }
  if (read.status === "other_artist") {
    return fail(invocation, "conflict", otherArtist.message, otherArtist.remediation);
  }
  if (read.status === "unlisted_release") {
    return fail(invocation, "stale_reference", unlistedRelease);
  }
  if (read.status === "unstated") {
    return {
      status: "blocked",
      error: operatorConflict(invocation, "tracks", unstatedTracks),
    };
  }
  if (read.status !== "ok") {
    return fail(
      invocation,
      "conflict",
      "this application did not say plainly which tracks of this album hold a file, so there is no evidence which files the import replaces",
    );
  }
  const reading = read.reading;
  const held = [...reading.held];
  const carried = new Set(selected.flatMap((member) => member.retained.trackIds));
  const files = new Set(held.filter(([track]) => carried.has(track)).map(([, file]) => file));
  const plan: AlbumPlan = {
    albumId,
    mediaId: first.retained.mediaId,
    releaseId: first.retained.releaseId,
    replaced: held
      .filter(([, file]) => files.has(file))
      .map(([track]) => track)
      .sort((a, b) => a - b),
    selected: reading.selected,
    // A selected release's file the import replaces is disclosed as replaced,
    // not as one that stays.
    switched: reading.switched.filter((track) => !files.has(reading.held.get(track) ?? 0)),
    held: heldKey(reading),
  };
  // The sender reads the held tracks again immediately before its command.
  const sent: AlbumGroupRequest = { ...group, held: plan.held };

  const room = await checkRoom(invocation, application, selected);
  if (room !== undefined) {
    return room;
  }

  const context: AlbumImportContext = {
    kind: contextKind,
    application,
    importMode,
    group: sent,
    sourceFiles: validation.sourceFiles,
    references: selected.map((candidate) => candidate.reference),
    album: plan,
    tracked: selected.some((candidate) => candidate.retained.sourceKind === "tracked_download"),
    warnings,
  };
  return {
    status: "ok",
    validated: context,
    warnings,
    observations: observationsFor(selected, plan, digests),
  };
}

/**
 * Whether the artist's folder has room for the album's files together, by the
 * mount the folder sits on.
 */
async function checkRoom(
  invocation: OperationInvocation,
  application: MediaApplication,
  selected: readonly Mapped[],
): Promise<PreconditionRead | undefined> {
  const refuse = (...reason: [Parameters<typeof operatorConflict>[1], string]) => ({
    status: "blocked" as const,
    error: operatorConflict(invocation, ...reason),
  });
  const sizes = selected.map(({ retained }) => retained.sizeBytes);
  const [first] = selected;
  const destination =
    first === undefined
      ? undefined
      : await readMediaFolder(invocation.adapter.client, application, first.retained.mediaId);
  if (destination === undefined) {
    return refuse(
      "folder",
      "this application reports no folder for the artist of these files, so there is no destination to check",
    );
  }
  if (sizes.includes(undefined)) {
    return refuse(
      "size",
      "this application reports no size for one of these files, so there is no evidence they fit",
    );
  }
  const bytes = sizes.reduce<number>((total, size) => total + (size ?? 0), 0);
  const space = await checkFreeSpaceTogether(invocation.adapter.client, application, [
    { destination, bytes },
  ]);
  if (space.status === "sufficient") {
    return undefined;
  }
  return space.status === "insufficient"
    ? refuse("space", "the destination does not have room for these files")
    : refuse(
        "unstatedSpace",
        "this application did not report free space for the destination, so there is no evidence these files fit",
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
  album: AlbumPlan,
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
    { key: `held:${String(album.albumId)}`, value: album.held },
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
  const album = context.album;
  const effects: Effect[] = [
    {
      application,
      severity: "destructive",
      summary: `imports ${String(context.group.members.length)} file(s) of album ${String(album.albumId)} into the library, which moves or copies them on the application's filesystem`,
    },
    {
      application,
      severity: "consequential",
      summary: `album ${String(album.albumId)} of ${recordKind} ${String(album.mediaId)} may switch its selected release to release ${String(album.releaseId)}, the one these files are mapped to`,
    },
  ];
  if (album.selected !== album.releaseId && album.switched.length > 0) {
    effects.push({
      application,
      severity: "consequential",
      summary: `switches album ${String(album.albumId)} from release ${String(album.selected)}, whose files back track(s) ${album.switched.join(", ")}; those files stay where they are, but are no longer the files of the album's selected release`,
    });
  }
  if (album.replaced.length > 0) {
    effects.push({
      application,
      severity: "destructive",
      summary: `replaces the file the library already holds for track(s) ${album.replaced.join(", ")} of album ${String(album.albumId)}, and with it every track that file backs`,
    });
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

  // Reserve every selected file alongside the album before the sender
  // revalidates the group. Disjoint sibling albums may share the download.
  const { clock, downloadClaims: claims } = invocation.state;
  const { application, album } = context;
  const { shared, blockedBy } = sourceBarriers(application, "import");
  const target = kindProfiles.album.units.claimKey(album.albumId);
  // Held tracks identify a replaced file by id alone. Its path could be
  // another album's source, so reserve all files until the replacement ends.
  const files = importFileTargets(
    application,
    album.replaced.length > 0 ? undefined : context.sourceFiles,
  );
  const sources = [
    folderTarget(application, album.mediaId),
    shared,
    ...files.shared,
    ...context.group.members.flatMap(({ origin, downloadIdentity }) =>
      origin.queueItemId !== undefined && downloadIdentity !== undefined
        ? importSourceTargets(application, origin.queueItemId, downloadIdentity)
        : [],
    ),
  ];
  const reservation = await reserveImportTarget(
    { clock, claims },
    invocation.adapter,
    target,
    sources,
    files.exclusive,
    blockedBy,
  );
  if (!reservation.ok) {
    return {
      status: "ok",
      unattempted: {
        ...createToolError({
          code: "conflict",
          application,
          message: `${application}: the album, artist folder or source could not be reserved, so the import was not sent`,
        }),
        ...reservation.error,
      },
    };
  }
  const { owner } = reservation;
  // The source barrier now excludes new file deletions. A prior one can
  // still be running in the background even after its DELETE answered.
  const advice = importDeletionAdvice(invocation.titleWrite, application, album.albumId);
  if (advice) {
    claims.release(owner);
    return {
      status: "ok",
      unattempted: createToolError({
        code: "conflict",
        application,
        message: `${application}: deletion overlapped validation, so the import was not sent`,
        remediation: advice,
      }),
    };
  }
  let albumReplyAt: number | undefined;
  let attemptedAt: number | undefined;
  const retain = (commandId?: string) =>
    claims.markPending(owner, {
      application,
      action: "import",
      kind: "album",
      mediaId: album.mediaId,
      unitIds: context.group.members.flatMap((member) => member.patch.trackIds),
      attemptedAt: attemptedAt ?? clock.now(),
      albumReplyAt,
      commandId,
    });
  let submission: Awaited<ReturnType<typeof submitAlbumImport>>;
  try {
    submission = await submitAlbumImport(
      invocation.adapter.client,
      application,
      [context.group],
      context.importMode,
      {
        onReply: () => {
          albumReplyAt = clock.elapsedMs();
        },
        onDispatch: () => {
          attemptedAt = clock.now();
        },
      },
    );
  } catch (error) {
    const failure = toolErrorForThrown(error, application, "server_composed");
    if (attemptedAt === undefined || toolErrorProvesNoEffect(failure.code)) {
      claims.release(owner);
      return { status: "ok", unattempted: failure };
    }
    retain();
    return {
      status: "ok",
      effects,
      outcomeUnknown:
        albumReplyAt === undefined
          ? { ...failure, recoverable: false, remediation: albumRestartRemediation }
          : failure,
    };
  }
  if (submission.status !== "ok") {
    claims.release(owner);
    return { status: "ok", unattempted: submission.error };
  }
  retain(submission.command.upstreamId);

  const record = invocation.state.jobs.project({
    application: context.application,
    command: { name: submission.command.name, upstreamId: submission.command.upstreamId },
    observation: observationForJob(submission.command.observation, submission.command.message),
    cancellation: { supported: false },
    redactMessage: submission.command.redact,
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
