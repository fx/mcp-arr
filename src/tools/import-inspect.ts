import { reprocessAlbumGroup } from "../adapters/import/albums.js";
import {
  type CandidateScanResult,
  reprocessCandidate,
  scanLibraryContext,
  scanTrackedDownload,
} from "../adapters/import/candidates.js";
import { compileCorrections, retainedLabels } from "../adapters/import/corrections.js";
import type {
  ImportAlbumGroup,
  ImportCandidate,
  ImportContextRow,
} from "../adapters/import/model.js";
import type { MediaApplication, MediaRecordKind } from "../adapters/library/model.js";
import { isMediaApplication } from "../adapters/library/model.js";
import { decodePageCursor, encodePageCursor, queryDigest } from "../adapters/library/paging.js";
import { present } from "../adapters/library/parse.js";
import { episodesOf, mediaApplicationProfiles } from "../adapters/media-application.js";
import { associatedAlbumKinds, associatedRecordKinds, createMediaMinter } from "./activity.js";
import { resolveQueueReference } from "./activity-references.js";
import { createToolError, type ToolError, toolErrorForReferenceFailure } from "./errors.js";
import {
  type CandidateReferenceContext,
  mintCandidateReference,
  resolveCandidateReference,
} from "./import-references.js";
import { resolveUpstreamId } from "./library.js";
import { wrongKindAdvice } from "./media-reference-advice.js";
import type { OperationHandler, OperationInvocation } from "./operations.js";
import { importInspectInputSchema } from "./schemas/acquisition.js";
import type { Continuation } from "./schemas/common.js";

/**
 * The `arr_import_inspect` handler.
 *
 * It is the only way a candidate reference comes into existence, which makes it
 * the boundary the whole manual-import surface rests on: a caller reaches a file
 * by asking about a queue row or a library record, never by naming a location,
 * and what comes back names each file by a token and a bare file name. The
 * adapter has already decided what may leave; this mints the references and
 * pages the answer.
 *
 * Reprocessing lives here rather than beside the import because it changes
 * nothing: it asks the application to re-decide a mapping and returns what it
 * said, which is a read however much it looks like a correction.
 */

const contextKind = "import-inspect";

function invalid(
  invocation: OperationInvocation,
  message: string,
  remediation?: string,
): ToolError {
  return createToolError({
    code: "invalid_input",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
    remediation,
  });
}

type Mapping = NonNullable<InspectInput["mapping"]>;

/**
 * Refuses a correction naming fields the application does not take. Leaving
 * them out is advised only where another correction remains.
 */
function checkCorrections(
  invocation: OperationInvocation,
  mapping: Mapping,
  untaken: readonly (keyof Mapping)[],
): ToolError | undefined {
  const named = untaken.filter((field) => mapping[field] !== undefined);
  if (named.length === 0) {
    return undefined;
  }
  // An empty language list clears the languages; an empty episode list is not
  // applied, so it corrects nothing.
  const { episodes, ...applied } = mapping;
  const others = Object.entries({ ...applied, ...(episodes?.length ? { episodes } : {}) }).some(
    ([field, value]) => value !== undefined && !named.some((refused) => refused === field),
  );
  const message = `this application takes no correction of a file's ${named.join(" or ")}`;
  const paths = named.map((field) => `mapping.${field}`).join(" and ");
  return others
    ? invalid(invocation, message, `Leave out ${paths}.`)
    : createToolError({
        code: "unsupported_capability",
        message: `${invocation.application}: ${message}`,
        application: invocation.application,
        remediation: `This application does not take ${paths}.`,
      });
}

type Resolved<TValue> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: ToolError };

interface PublishedCandidate {
  readonly reference: string;
  readonly fileName?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly seasonNumber?: number | undefined;
  readonly quality?: ImportCandidate["quality"];
  readonly languages?: readonly string[] | undefined;
  readonly releaseGroup?: string | undefined;
  readonly releaseType?: string | undefined;
  readonly customFormats?: readonly string[] | undefined;
  readonly customFormatScore?: number | undefined;
  readonly indexerFlags?: readonly string[] | undefined;
  readonly decision: ImportCandidate["decision"];
  readonly existingLibraryFile: boolean;
  readonly sourceKind: ImportCandidate["sourceKind"];
  readonly media?: PublishedIdentity | undefined;
  readonly album?: PublishedIdentity | undefined;
  readonly release?: string | undefined;
  readonly tracks?: readonly string[] | undefined;
}

type MediaMinter = ReturnType<typeof createMediaMinter>;
type PublishedIdentity = ReturnType<MediaMinter>;

/** Whether this application validates and imports an album at a time. */
function importsByAlbum(application: MediaApplication): boolean {
  return mediaApplicationProfiles[application].importUnit === "album";
}

/**
 * Publishes one candidate, named by a reference this call mints.
 *
 * Built one property at a time, like every other model-facing mapping in this
 * project: the adapter's candidate carries a retained context that must not
 * leave, and a spread would take it with it.
 */
function publishCandidate(
  invocation: OperationInvocation,
  candidate: ImportCandidate,
  mint?: MediaMinter,
): PublishedCandidate | undefined {
  const reference = mintCandidateReference(invocation.state.references, candidate);
  if (reference === undefined) {
    return undefined;
  }
  // The album mapping is published only where the application imports by
  // album; the other applications' candidates keep the shape they had.
  const music =
    mint === undefined
      ? {}
      : {
          media:
            candidate.media === undefined
              ? undefined
              : mint(candidate.media, associatedRecordKinds),
          album:
            candidate.album === undefined ? undefined : mint(candidate.album, associatedAlbumKinds),
          release: candidate.release === undefined ? undefined : String(candidate.release),
          tracks: candidate.tracks?.map((track) => track.id),
        };
  return {
    reference,
    fileName: candidate.fileName,
    sizeBytes: candidate.sizeBytes,
    seasonNumber: candidate.seasonNumber,
    quality: candidate.quality,
    languages: candidate.languages,
    releaseGroup: candidate.releaseGroup,
    releaseType: candidate.releaseType,
    customFormats: candidate.customFormats,
    customFormatScore: candidate.customFormatScore,
    indexerFlags: candidate.indexerFlags,
    decision: candidate.decision,
    existingLibraryFile: candidate.existingLibraryFile,
    sourceKind: candidate.sourceKind,
    ...music,
  };
}

/**
 * Publishes the album groups a page shows — those its candidates belong to,
 * and the albums it holds that the scan named only by context rows — each with
 * the references of its candidates shown here and the library's context rows
 * for it.
 *
 * A group is a fact about the whole scan, so its releases, its mixed mark, and
 * its member count are the same on every page that shows it, while what one
 * page publishes, and mints references for, is bounded by that page's size:
 * at most an album and an artist reference for each entry of it. Context rows
 * mint nothing, and are bounded by the scan limit.
 */
function publishAlbums(
  application: MediaApplication,
  groups: readonly ImportAlbumGroup[],
  shown: readonly { readonly candidate: ImportCandidate; readonly reference: string }[],
  context: readonly ImportContextRow[],
  mint: MediaMinter,
) {
  const profile = mediaApplicationProfiles[application];
  return groups.map((group) => ({
    album:
      group.albumId === undefined
        ? undefined
        : mint({ application, kind: "album", id: String(group.albumId) }, associatedAlbumKinds),
    media:
      group.mediaId === undefined
        ? undefined
        : mint(
            { application, kind: profile.record.kind, id: String(group.mediaId) },
            associatedRecordKinds,
          ),
    releases: group.releases.map(String),
    // Not executable until a reprocess maps every file of the group to one.
    mixed: group.releases.length > 1,
    members: group.members,
    candidates: shown
      .filter((entry) => entry.candidate.context.albumId === group.albumId)
      .map((entry) => entry.reference),
    context: context
      .filter((row) => row.albumId === group.albumId)
      .map((row) => ({
        fileName: row.fileName,
        release: row.releaseId === undefined ? undefined : String(row.releaseId),
        tracks: row.trackIds?.map(String),
      })),
  }));
}

/** The upstream id a media reference names, held to one record kind where `kind` is given. */
function mediaIdOf(
  invocation: OperationInvocation,
  token: string,
  kind?: MediaRecordKind,
): Resolved<number> {
  const resolution = invocation.state.references.resolve(token, "media");
  if (!resolution.ok) {
    return {
      ok: false,
      error: toolErrorForReferenceFailure(resolution.reason, "media", invocation.application),
    };
  }
  const entry = resolution.entry;
  if (!entry.applications.includes(invocation.application)) {
    return { ok: false, error: invalid(invocation, "media names a different application") };
  }
  if (entry.payload.kind !== "domain") {
    return { ok: false, error: invalid(invocation, "media does not name a library record") };
  }
  // Before the identifier is read: a lookup result's may be no number, and the
  // kind is what the caller has to change.
  const given = entry.payload.snapshot.detail?.kind;
  if (kind !== undefined && given !== kind) {
    return {
      ok: false,
      error: invalid(
        invocation,
        `media must name a record of kind ${kind}`,
        wrongKindAdvice(kind, given),
      ),
    };
  }
  const upstreamId = entry.payload.snapshot.upstreamId;
  const id = /^\d+$/u.test(upstreamId) ? Number(upstreamId) : Number.NaN;
  if (!Number.isSafeInteger(id)) {
    return { ok: false, error: invalid(invocation, "media does not name a single record") };
  }
  return { ok: true, value: id };
}

function scanRefusal(invocation: OperationInvocation, status: "absent" | "unmapped"): ToolError {
  return status === "absent"
    ? createToolError({
        code: "stale_reference",
        message: `${invocation.application}: that download or record is no longer there; repeat the query the reference came from`,
        application: invocation.application,
      })
    : invalid(
        invocation,
        "that download or record names no location on this application, so there is nothing to inspect",
      );
}

interface InspectInput {
  readonly source: "queue_item" | "library_context" | "candidate_reprocess";
  readonly queue?: string;
  readonly media?: string;
  readonly seasonNumber?: number;
  readonly candidate?: string;
  readonly mapping?: {
    readonly media?: string;
    readonly episodes?: readonly string[];
    readonly album?: string;
    readonly releaseOf?: string;
    readonly tracks?: readonly string[];
    readonly quality?: string;
    readonly languages?: readonly string[];
    readonly releaseGroup?: string;
  };
  readonly pageSize: number;
  readonly cursor?: string;
}

export const importInspectHandler: OperationHandler = async (invocation) => {
  const application = invocation.application;
  if (!isMediaApplication(application)) {
    return {
      status: "error",
      error: invalid(invocation, "manual import is a workflow of the media applications only"),
    };
  }
  const parsed = importInspectInputSchema.safeParse(invocation.input);
  if (!parsed.success) {
    return {
      status: "error",
      error: invalid(invocation, "the arguments do not match the arr_import_inspect input schema"),
    };
  }
  const input = parsed.data as InspectInput;

  return input.source === "candidate_reprocess"
    ? reprocess(invocation, application, input)
    : scan(invocation, application, input);
};

/**
 * The page window one scan answers within.
 *
 * The digest binds a continuation to the query that produced it, exactly as the
 * library and configuration readers do, so a cursor cannot carry a caller from
 * one scan into another's results.
 */
function windowFor(invocation: OperationInvocation, input: InspectInput) {
  const digest = queryDigest([
    invocation.application,
    input.source,
    input.queue ?? input.media ?? "",
    input.seasonNumber,
    input.pageSize,
  ]);
  if (input.cursor === undefined) {
    return { ok: true as const, digest, offset: 0 };
  }
  const decoded = decodePageCursor(input.cursor, digest);
  return decoded.ok
    ? { ok: true as const, digest, offset: decoded.offset }
    : { ok: false as const, digest, offset: 0 };
}

async function scan(
  invocation: OperationInvocation,
  application: MediaApplication,
  input: InspectInput,
): Promise<Awaited<ReturnType<OperationHandler>>> {
  const paging = windowFor(invocation, input);
  if (!paging.ok) {
    return {
      status: "error",
      error: invalid(
        invocation,
        "that continuation belongs to a different scan; repeat the first page with these arguments",
      ),
    };
  }
  const window = { offset: paging.offset, pageSize: input.pageSize };

  // The published schema pairs each source with the reference it requires, so a
  // missing one is a shape this handler was never given. It is refused rather
  // than stood in for: an empty token would be resolved, refused, and reported
  // as a reference the caller supplied, which is not what happened.
  const token = input.source === "queue_item" ? input.queue : input.media;
  if (token === undefined) {
    return {
      status: "error",
      error: invalid(invocation, "that source names no reference to inspect"),
    };
  }

  let result: CandidateScanResult;
  if (input.source === "queue_item") {
    const resolved = resolveQueueReference(invocation.state.references, token, application);
    if (!resolved.ok) {
      return { status: "error", error: resolved.error };
    }
    result = await scanTrackedDownload(
      invocation.adapter.client,
      application,
      { queueItemId: resolved.value.queueItemId, mediaId: resolved.value.mediaId },
      window,
    );
  } else {
    // An application that imports by album is handed album and track
    // references as readily as artist ones, and an album's number read as an
    // artist's would scan an unrelated artist's folder, so its library context
    // must name the record kind itself, and has no season to narrow it to.
    // Sonarr and Radarr keep the checks they were specified with.
    const byAlbum = importsByAlbum(application);
    if (byAlbum && input.seasonNumber !== undefined) {
      return {
        status: "error",
        error: invalid(invocation, "this application has no seasons to narrow a scan to"),
      };
    }
    const media = mediaIdOf(
      invocation,
      token,
      byAlbum ? mediaApplicationProfiles[application].record.kind : undefined,
    );
    if (!media.ok) {
      return { status: "error", error: media.error };
    }
    result = await scanLibraryContext(
      invocation.adapter.client,
      application,
      { mediaId: media.value, seasonNumber: input.seasonNumber },
      window,
    );
  }

  if (result.status !== "ok") {
    return { status: "error", error: scanRefusal(invocation, result.status) };
  }

  const mint = importsByAlbum(application)
    ? createMediaMinter(invocation.state.references)
    : undefined;
  const shown = result.scan.items.flatMap((candidate) => {
    const entry = publishCandidate(invocation, candidate, mint);
    return entry === undefined ? [] : [{ candidate, reference: entry.reference, entry }];
  });
  const published = shown.map((item) => item.entry);
  const continuation: Continuation = {
    pageSize: input.pageSize,
    // An album the scan names only by context rows takes a slot of the page
    // as a candidate does.
    returned: published.length + result.scan.albums.filter((group) => group.members === 0).length,
    hasMore: result.scan.hasMore,
    ...(result.scan.hasMore
      ? { cursor: encodePageCursor(paging.digest, paging.offset + input.pageSize) }
      : {}),
  };

  return {
    status: "ok",
    data: {
      source: input.source,
      candidates: published,
      ...(mint === undefined
        ? {}
        : {
            albums: publishAlbums(
              application,
              result.scan.albums,
              shown,
              result.scan.context,
              mint,
            ),
          }),
    },
    continuation,
    warnings: [
      ...(result.scan.warnings ?? []),
      ...(published.length === result.scan.items.length
        ? []
        : [
            `${String(result.scan.items.length - published.length)} of the file(s) this instance returned cannot be named by a reference and are not shown`,
          ]),
    ],
  };
}

/**
 * Re-decides one candidate with an explicit correction.
 *
 * It imports nothing, which is why it is a read: the application re-runs its
 * own decision engine and answers with what it would do, and the caller gets a
 * new reference bound to the mapping it just saw.
 */
async function reprocess(
  invocation: OperationInvocation,
  application: MediaApplication,
  input: InspectInput,
): Promise<Awaited<ReturnType<OperationHandler>>> {
  if (input.candidate === undefined) {
    return {
      status: "error",
      error: invalid(invocation, "reprocessing names no candidate to re-decide"),
    };
  }
  const resolved = resolveCandidateReference(
    invocation.state.references,
    input.candidate,
    application,
    "candidate",
  );
  if (!resolved.ok) {
    return { status: "error", error: resolved.error };
  }
  const retained = resolved.value;
  if (importsByAlbum(application)) {
    return reprocessAlbum(invocation, application, input, retained);
  }

  const mapping = input.mapping ?? {};
  const takesEpisodes = episodesOf(mediaApplicationProfiles[application]) !== undefined;
  const refused = checkCorrections(invocation, mapping, [
    "album",
    "releaseOf",
    "tracks",
    ...(takesEpisodes || !mapping.episodes?.length ? [] : (["episodes"] as const)),
  ]);
  if (refused !== undefined) {
    return { status: "error", error: refused };
  }
  const mediaId = mapping.media === undefined ? undefined : mediaIdOf(invocation, mapping.media);
  if (mediaId !== undefined && !mediaId.ok) {
    return { status: "error", error: mediaId.error };
  }
  const episodeIds: number[] = [];
  for (const token of mapping.episodes ?? []) {
    const episode = mediaIdOf(invocation, token);
    if (!episode.ok) {
      return { status: "error", error: episode.error };
    }
    episodeIds.push(episode.value);
  }

  // The retained episodes belong to the media this reference was bound to, so a
  // correction that moves the file to a different one leaves them behind rather
  // than taking them along: a caller who selected another series did not select
  // this series' episode, and an element saying otherwise is one both this
  // server and the instance would approve. Where the caller named episodes,
  // those are the mapping; where it named none against a moved media, the
  // element names none and the application answers with its own rejection.
  const movedMedia = mediaId !== undefined && mediaId.value !== retained.mediaId;
  const carriedEpisodeIds = movedMedia ? undefined : retained.episodeIds;

  const labels = retainedLabels(retained);
  const compiled = await compileCorrections(invocation.adapter.client, application, {
    mediaId: mediaId?.value ?? retained.mediaId,
    episodeIds: episodeIds.length > 0 ? episodeIds : carriedEpisodeIds,
    quality: mapping.quality ?? labels.quality,
    languages: mapping.languages ?? labels.languages,
    releaseGroup: mapping.releaseGroup ?? labels.releaseGroup,
  });
  if (compiled.status !== "ok") {
    return { status: "error", error: invalid(invocation, compiled.reason) };
  }

  const decided = await reprocessCandidate(
    invocation.adapter.client,
    application,
    {
      sourceKind: retained.sourceKind,
      queueItemId: retained.queueItemId,
      scanMediaId: retained.scanMediaId,
      seasonNumber: retained.seasonNumber,
      mediaId: retained.queueMediaId,
    },
    retained.fileIdentity,
    compiled.compiled.patch,
  );
  if (decided.status !== "ok") {
    return { status: "error", error: decided.error };
  }

  const published = publishCandidate(invocation, decided.candidate);
  if (published === undefined) {
    return {
      status: "error",
      error: invalid(invocation, "that candidate can no longer be named by a reference"),
    };
  }

  return {
    status: "ok",
    data: { source: input.source, candidates: [published] },
    warnings:
      compiled.compiled.corrected.length === 0
        ? []
        : [`corrected ${compiled.compiled.corrected.join(", ")}`],
  };
}

/**
 * Re-decides the whole album group a candidate belongs to, with a correction.
 *
 * The application judges an album's files as one group and ignores a track
 * mapping, so a correction naming tracks is refused before anything is read,
 * and every other correction — the artist, the album, the release, the
 * quality, the release group — is applied to every candidate of the group the
 * candidate's inspection returned. A release is named by a candidate whose
 * release every file takes, which is how a group whose files named two
 * releases is mapped to the one the caller chose.
 */
async function reprocessAlbum(
  invocation: OperationInvocation,
  application: MediaApplication,
  input: InspectInput,
  retained: CandidateReferenceContext,
): Promise<Awaited<ReturnType<OperationHandler>>> {
  const mapping = input.mapping ?? {};
  // Checked first: no correction of the mapping gets past it.
  if (retained.groupMembers === undefined) {
    return {
      status: "error",
      error: {
        ...invalid(
          invocation,
          "that candidate's album group could not be read whole — it is too large, or its scan was cut short — so it cannot be reprocessed as one",
          "This server cannot reprocess that candidate, whatever mapping names.",
        ),
        recoverable: false,
      },
    };
  }
  const refused = checkCorrections(invocation, mapping, ["tracks", "episodes", "languages"]);
  if (refused !== undefined) {
    return { status: "error", error: refused };
  }

  const record = mediaApplicationProfiles[application].record.kind;
  const media =
    mapping.media === undefined
      ? undefined
      : resolveUpstreamId(invocation, mapping.media, record, "media");
  if (media !== undefined && !media.ok) {
    return { status: "error", error: media.error };
  }
  const album =
    mapping.album === undefined
      ? undefined
      : resolveUpstreamId(invocation, mapping.album, "album", "album");
  if (album !== undefined && !album.ok) {
    return { status: "error", error: album.error };
  }
  // The group's earlier corrections lie beneath this one's, so correcting one
  // thing never undoes another. A release belongs to its album, so moving the
  // group to another album leaves the earlier release behind.
  const prior = retained.groupCorrection ?? {};
  const albumCorrection = album?.value ?? prior.albumId;
  const albumId = albumCorrection ?? retained.albumId;
  const albumMoved = album !== undefined && album.value !== (prior.albumId ?? retained.albumId);

  let releaseId = albumMoved ? undefined : prior.releaseId;
  if (mapping.releaseOf !== undefined) {
    const source = resolveCandidateReference(
      invocation.state.references,
      mapping.releaseOf,
      application,
      "releaseOf",
    );
    if (!source.ok) {
      return { status: "error", error: source.error };
    }
    if (source.value.releaseId === undefined || source.value.albumId !== albumId) {
      return {
        status: "error",
        error: invalid(
          invocation,
          "releaseOf must name a candidate mapped to a release of this album",
        ),
      };
    }
    releaseId = source.value.releaseId;
  }

  const correction = present({
    mediaId: media?.value ?? prior.mediaId,
    albumId: albumCorrection,
    releaseId,
    quality: mapping.quality ?? prior.quality,
    releaseGroup: mapping.releaseGroup ?? prior.releaseGroup,
  });
  const compiled = await compileCorrections(invocation.adapter.client, application, {
    quality: correction?.quality,
    releaseGroup: correction?.releaseGroup,
  });
  if (compiled.status !== "ok") {
    return { status: "error", error: invalid(invocation, compiled.reason) };
  }

  const decided = await reprocessAlbumGroup(
    invocation.adapter.client,
    application,
    {
      sourceKind: retained.sourceKind,
      queueItemId: retained.queueItemId,
      scanMediaId: retained.scanMediaId,
      seasonNumber: retained.seasonNumber,
      mediaId: retained.queueMediaId,
    },
    retained.groupMembers,
    {
      ...compiled.compiled.patch,
      mediaId: correction?.mediaId ?? retained.mediaId,
      albumId,
      releaseId,
    },
    retained.downloadIdentity,
  );
  if (decided.status !== "ok") {
    return { status: "error", error: decided.error };
  }

  const mint = createMediaMinter(invocation.state.references);
  const shown = decided.candidates.flatMap((decidedCandidate) => {
    const candidate = {
      ...decidedCandidate,
      context: { ...decidedCandidate.context, groupCorrection: correction },
    };
    const entry = publishCandidate(invocation, candidate, mint);
    return entry === undefined ? [] : [{ candidate, reference: entry.reference, entry }];
  });
  const corrected = [
    ...(media === undefined ? [] : ["artist"]),
    ...(album === undefined ? [] : ["album"]),
    ...(mapping.releaseOf === undefined ? [] : ["release"]),
    ...(mapping.quality === undefined ? [] : ["quality"]),
    ...(mapping.releaseGroup === undefined ? [] : ["releaseGroup"]),
  ];
  return {
    status: "ok",
    data: {
      source: input.source,
      candidates: shown.map((item) => item.entry),
      albums: publishAlbums(application, decided.albums, shown, decided.context, mint),
    },
    warnings: [
      "the whole album group was reprocessed together, as this application validates it",
      ...(corrected.length === 0 ? [] : [`corrected ${corrected.join(", ")}`]),
      ...(shown.length === decided.candidates.length
        ? []
        : [
            `${String(decided.candidates.length - shown.length)} of the file(s) this instance returned cannot be named by a reference and are not shown`,
          ]),
    ],
  };
}

export const importInspectContextKind = contextKind;
