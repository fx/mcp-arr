import {
  type JudgedDownload,
  type MediaProfile,
  profileFor,
  type QueueSnapshot,
  type QueueSnapshotRow,
  readQueueForMedia,
  readQueueSnapshot,
  sameQueueState,
} from "../../adapters/activity/media.js";
import type { QueueItem } from "../../adapters/activity/model.js";
import { allCommandsEnded, noUnfinishedCommand } from "../../adapters/activity/shared.js";
import {
  type AlbumGroupRequest,
  heldKey,
  readHeldTracks,
  sourcePathRemediation,
  validateAlbumImport,
} from "../../adapters/import/albums.js";
import {
  type CandidateOrigin,
  readMediaFolder,
  scanTrackedDownload,
} from "../../adapters/import/candidates.js";
import {
  checkFreeSpace,
  type ImportRefusal,
  isImportable,
  validateForImport,
} from "../../adapters/import/corrections.js";
import type { ImportFileRequest } from "../../adapters/import/execute.js";
import type { ImportCandidate } from "../../adapters/import/model.js";
import { commandGoneWarning, readCommandRecord } from "../../adapters/jobs.js";
import { isMediaApplication, type MediaApplication } from "../../adapters/library/model.js";
import { defaultScanLimit } from "../../adapters/library/paging.js";
import type { LibraryTitle } from "../../adapters/library/titles.js";
import {
  manualImportCommandName,
  mediaApplicationProfiles,
} from "../../adapters/media-application.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import { isUpstreamError } from "../../http/errors.js";
import {
  type BlockingClaim,
  type ClaimRefusal,
  folderTarget,
  type PendingAction,
  type PendingAlbumRemoval,
  type PendingDownload,
  type PendingOutcome,
} from "../../state/download-claims.js";
import {
  type AddDestination,
  addTarget,
  deletionTarget,
  destinationConflict,
  type FileDeletion,
  type TitleWrite,
  titleLockKey,
} from "../../state/title-locks.js";
import type { ToolError } from "../errors.js";
import { operatorRemediations } from "../import-refusals.js";
import { maxBulkItems } from "../schemas/common.js";
import type { MediaContext } from "./context.js";
import { type MediaError, stillRunningError } from "./errors.js";
import {
  downloadKindOf,
  type KindUnits,
  kindProfiles,
  ownRows,
  ownsDownloads,
  type QueueScope,
  type TitleKind,
} from "./kinds.js";
import { publishedText } from "./published-text.js";
import { type Resolution, resolutionOf } from "./resolution.js";
import type { DownloadState, ReportedDownload } from "./schemas.js";
import { canPublishTitleId, namedTitle } from "./titles.js";
import type { NumberedPart, TitleId, UnitParts } from "./units.js";

export { episodesLabel } from "./units.js";

/**
 * Downloads, as the `media` toolset talks about them.
 *
 * The applications list a download once per episode it covers, so a season
 * pack is several queue rows. Everything here works on the download instead:
 * rows are grouped by the download identity they share, a download is
 * classified once from all of its rows, and both `media_status` and
 * `media_fix` call the same {@link judgeDownload}, so the remedy one reports
 * is the remedy the other applies.
 */

/** One download: the queue rows that share its identity, in the order upstream listed them. */
export interface Download {
  /** The download's claim key: its application and identity, or its one row. */
  readonly key: string;
  /**
   * Whether the rows carry a download identity. Rows that do not cannot be
   * told apart from the other rows of the same download, so each is its own
   * download and never given the `import` remedy.
   */
  readonly identified: boolean;
  /** Never empty. The first row is the one an action is sent through. */
  readonly rows: readonly QueueItem[];
  /**
   * The first row's download identifier digested exactly as written, where
   * the read that grouped it carried one: what tells this download from one
   * whose identifier differs only in spacing.
   */
  readonly verbatimIdentity?: string | undefined;
}

function keyOf(
  application: string,
  identity: string | undefined,
  queueItemId: number,
): { readonly key: string; readonly identified: boolean } {
  return identity === undefined
    ? { key: `${application}\u0000row:${queueItemId}`, identified: false }
    : { key: `${application}\u0000id:${identity}`, identified: true };
}

/**
 * Groups queue rows into downloads, each placed where its first row was.
 */
export function groupDownloads(
  items: readonly QueueItem[],
  verbatim?: ReadonlyMap<number, string>,
): Download[] {
  const groups = new Map<string, { identified: boolean; rows: QueueItem[] }>();
  for (const item of items) {
    const { key, identified } = keyOf(
      item.application,
      item.origin?.downloadIdentity,
      item.context.queueItemId,
    );
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { identified, rows: [item] });
    } else {
      group.rows.push(item);
    }
  }
  return [...groups].map(([key, group]) => {
    const first = group.rows[0]?.context.queueItemId;
    const exact = first === undefined ? undefined : verbatim?.get(first);
    return {
      key,
      identified: group.identified,
      rows: group.rows,
      ...(exact === undefined ? {} : { verbatimIdentity: exact }),
    };
  });
}

/** Why a row is stuck, as the remedy table distinguishes it. */
type StuckCause =
  | "unavailable"
  | "failed"
  | "stalled"
  | "import_blocked"
  | "import_failed"
  | "unrecognized";

type RowVerdict =
  | { readonly state: Exclude<DownloadState, "stuck"> }
  | { readonly state: "stuck"; readonly cause: StuckCause };

/**
 * The one sentence each outcome is explained with.
 *
 * A closed table, so no reason ever carries text an instance wrote: an
 * upstream status message names release titles and paths verbatim, and the
 * one-sentence reason is what a caller reads.
 */
export const downloadReasons = {
  unavailable: "The downloader holding it cannot be reached, so nothing can be changed.",
  failed: "The download failed.",
  stalled: "The downloader reports a problem with it, such as nothing to download it from.",
  unrecognized: "It is in a state this server does not recognize.",
  unnamed: "The queue does not say which download it is, so it is left alone.",
  importable: "It finished downloading but its files were not moved into the library.",
  unidentified:
    "Its parts cannot be told apart from other downloads, so its files cannot be matched safely.",
  filesNotFound: "Its files could not be found.",
  noFiles: "No files were found in it.",
  tooManyFiles: "It holds more files than can be checked in one call.",
  unidentifiedFiles: "Some of its files could not be identified.",
  unmatched: "A file could not be matched to a movie or episode.",
  otherTitle: "A file is matched to a different title than this one.",
  refused: "A file was refused for import and needs a person to look at it.",
  libraryHasFile: "The library already has a file for a movie or episode it would import.",
  libraryCannotSay:
    "The library could not confirm it has no file for a movie or episode it would import.",
  noFolder: "The library has no folder to move its files into.",
  noSpace: "There is not enough free space to move its files into the library.",
  unverifiedSpace: "Free space for its files could not be confirmed.",
  changed: "Its files changed while they were being checked.",
  checkFailed: "Its files could not be checked because a request failed.",
  targetBeingFixed: "Another download for the same movie or episode is being fixed.",
  targetImporting: "Another download is, or may be, being imported into the same movie or episode.",
  alreadyFixing: "It is already being fixed.",
  tooManyFixes: "Too many fixes are in progress; try again later.",
  fixesUnanswered:
    "Too many earlier changes went unanswered, so nothing more can be fixed until this server's operator clears them.",
  queueIncomplete: "This title's queue is too long to read in full, so it is left alone.",
  importFailed: "Its import failed and needs a person to look at it.",
  unmatchedTrack: "A file could not be matched to a track and release.",
  trackHasFile: "The library already has a file for a track it would import.",
  tracksUnknown: "The library could not confirm the tracks and files on this release.",
  albumUnavailable: "The album is no longer monitored or could not be confirmed for this title.",
  albumBeingFixed: "Another call is already changing this album.",
  albumImporting: "Another download is, or may be, being imported into the same album.",
  otherRelease: "A file is matched to a release other than the one selected for its album.",
  tooManyReleases: "Its album has more releases than can be checked in one call.",
  mappingChanged: "The library could not confirm the files and their track matches.",
  unclearPaths: "Its files' paths are ambiguous, so a person has to import them.",
  sourceInUse: "Another call may be using files from this download.",
  severalEntries:
    "It spans several queue entries, which this server does not act on together; resolve it directly in the source of albums.",
  extentUnread: "Its full extent could not be read from the queue, so it is left alone.",
  stateChanged: "It changed state while it was being checked, so it is left alone.",
} as const;

/** What a refused download claim means, whether consulted or attempted. */
export const claimReasons: Readonly<Record<ClaimRefusal, string>> = {
  held: downloadReasons.alreadyFixing,
  full: downloadReasons.tooManyFixes,
};

/** Every tracked state that says the download itself failed, in each application's words. */
const failedStates = new Set([
  "failed",
  "failed_pending",
  "download_failed",
  "download_failed_pending",
]);

/**
 * One row's state, from the download-state table.
 *
 * The order is the table's precedence. A pending release is waiting whatever
 * else it says, and nothing can be changed through an unreachable downloader.
 * Then the tracked state decides before the client's status:
 * `TrackedDownloadService` in all three applications keeps a state that has
 * left `downloading` while the client's status goes on changing, so a client
 * can report a failure for a download whose import is pending, blocked, under
 * way or done, and replacing that one would blocklist a release that did
 * download. A client's failure is therefore acted on only where the row rules
 * such an import out. A warning on a download that is still downloading is the
 * stalled case. Anything the table does not name is stuck with no remedy,
 * because a state nobody wrote a rule for is not one to act on.
 *
 * A warning alone does not say what is wrong: a blocked import carries the
 * same one, and a download the client only holds back can. So it reads as
 * stalled only where the row says both that the download has not reached its
 * import and what the client is doing with it. `QueueService` in Sonarr
 * 4.0.19.2979, Radarr 6.3.0.10514 and Lidarr 3.1.6.5079 writes the status, the
 * tracked state and the tracked status of every tracked download, so a row
 * without one is not known, never a "no".
 */
function rowVerdict(item: QueueItem): RowVerdict {
  const { status, trackedState, trackedStatus } = item.evidence;
  const troubled = trackedStatus === "warning" || trackedStatus === "error";
  if (item.kind === "pending_release") {
    return { state: "waiting" };
  }
  if (status === "download_client_unavailable") {
    return { state: "stuck", cause: "unavailable" };
  }
  if (trackedState === "import_failed") {
    return { state: "stuck", cause: "import_failed" };
  }
  if (trackedState === "import_blocked" || (trackedState === "import_pending" && troubled)) {
    return { state: "stuck", cause: "import_blocked" };
  }
  if (
    status === "failed" &&
    (trackedState === undefined ||
      trackedState === "unknown" ||
      (trackedState === "import_pending" && trackedStatus !== "ok"))
  ) {
    return { state: "stuck", cause: "unrecognized" };
  }
  if (
    trackedState === "importing" ||
    trackedState === "imported" ||
    trackedState === "import_pending" ||
    (status === "completed" && trackedState === undefined)
  ) {
    return { state: "importing" };
  }
  if (status === "failed" || (trackedState !== undefined && failedStates.has(trackedState))) {
    return { state: "stuck", cause: "failed" };
  }
  if (status === "queued" || status === "paused") {
    return { state: "queued" };
  }
  if (status === "warning" || troubled) {
    return {
      state: "stuck",
      cause: trackedState === "downloading" && status !== "unknown" ? "stalled" : "unrecognized",
    };
  }
  if (status === "downloading" && (trackedState === undefined || trackedState === "downloading")) {
    return { state: "downloading" };
  }
  return { state: "stuck", cause: "unrecognized" };
}

/**
 * Whether a row can be a release the application only holds and has not sent
 * to a client. `PendingReleaseService` in all three applications lists one as
 * delayed, fallback, or client unavailable, with no tracked state, tracked
 * status, or download identifier, so only there is their absence a real "no".
 * A tracked download can have an unavailable client too, so that status says
 * so only where all three are absent.
 */
function isPendingRelease(row: QueueItem): boolean {
  const { status, trackedState, trackedStatus } = row.evidence;
  return (
    row.kind === "pending_release" ||
    (status === "download_client_unavailable" &&
      trackedState === undefined &&
      trackedStatus === undefined &&
      row.origin?.downloadIdentity === undefined)
  );
}

/**
 * Whether a row's download is being imported, or does not say that it is not.
 *
 * The tracked state decides, whatever the client's status says:
 * `TrackedDownloadService` in all three applications keeps a state that has
 * left `downloading` while the client's status goes on changing. A pending
 * import is ruled out only by the warning or error that blocks it.
 */
function mayBeImporting(row: QueueItem): boolean {
  const { trackedState, trackedStatus } = row.evidence;
  if (isPendingRelease(row)) {
    return false;
  }
  if (trackedState === "import_pending") {
    return trackedStatus !== "warning" && trackedStatus !== "error";
  }
  return (
    trackedState === undefined ||
    trackedState === "unknown" ||
    trackedState === "importing" ||
    trackedState === "imported"
  );
}

/**
 * Whether a row belongs to a download but does not say which. The
 * applications track a download by its identifier and refuse a blank one
 * (`Cached.Set`), so such a row can be any download's.
 */
function namesNoDownload(row: QueueItem): boolean {
  return row.origin?.downloadIdentity === undefined && !isPendingRelease(row);
}

/**
 * A download's state and remedy, from the evidence alone.
 *
 * The `import` remedy is provisional here: it says the rows look like an
 * import the server could finish, and only {@link judgeDownload} — which
 * scans the files and asks the library — turns that into a remedy anybody
 * reports or applies.
 */
export type Classification =
  | { readonly state: Exclude<DownloadState, "stuck"> }
  | { readonly state: "stuck"; readonly remedy: "replace" | "none"; readonly reason: string }
  | { readonly state: "stuck"; readonly remedy: "import"; readonly provisional: true };

const statePrecedence: readonly DownloadState[] = [
  "stuck",
  "importing",
  "downloading",
  "queued",
  "waiting",
];

/**
 * Classifies one download from every row it has.
 *
 * A download held for an import is `importing` whatever its rows say: until
 * the import runs, they still look stuck. One held for a replacement is stuck
 * with no remedy, because it is already being fixed. Otherwise the most
 * pressing row decides the state, and a stuck download's remedy is decided
 * over all of its stuck rows — an unreachable downloader blocks everything, a
 * failed or stalled row means the release is replaced, and only a download
 * whose every stuck row is a blocked import may be imported. A download with
 * no identity gets neither: nothing would show whether it is one an earlier
 * action was already sent for.
 */
export function classifyDownload(
  download: Download,
  pending: PendingAction | undefined,
): Classification {
  if (pending === "import") {
    return { state: "importing" };
  }
  if (pending === "replace") {
    // Replaced, perhaps. Leave the download alone while its claim stands.
    return { state: "stuck", remedy: "none", reason: downloadReasons.alreadyFixing };
  }
  const verdicts = download.rows.map(rowVerdict);
  const state =
    statePrecedence.find((candidate) => verdicts.some((verdict) => verdict.state === candidate)) ??
    "stuck";
  if (state !== "stuck") {
    return { state };
  }
  const causes = new Set(
    verdicts.flatMap((verdict) => (verdict.state === "stuck" ? [verdict.cause] : [])),
  );
  if (causes.has("unavailable")) {
    return { state, remedy: "none", reason: downloadReasons.unavailable };
  }
  if (causes.has("failed") || causes.has("stalled")) {
    return download.identified
      ? {
          state,
          remedy: "replace",
          reason: causes.has("failed") ? downloadReasons.failed : downloadReasons.stalled,
        }
      : { state, remedy: "none", reason: downloadReasons.unnamed };
  }
  if (causes.has("unrecognized")) {
    return { state, remedy: "none", reason: downloadReasons.unrecognized };
  }
  // An import the application tried and failed is not one to try again unseen.
  if (causes.has("import_failed")) {
    return { state, remedy: "none", reason: downloadReasons.importFailed };
  }
  if (!download.identified) {
    return { state, remedy: "none", reason: downloadReasons.unidentified };
  }
  return { state, remedy: "import", provisional: true };
}

/** A download's state and remedy, once an `import` has been confirmed or refused. */
export type Judgement =
  | { readonly state: Exclude<DownloadState, "stuck"> }
  | { readonly state: "stuck"; readonly remedy: "replace" | "none"; readonly reason: string }
  | ({
      readonly state: "stuck";
      readonly remedy: "import";
      readonly reason: string;
    } & ConfirmedImport);

/**
 * What a confirmed import submits: each file on its own, or — into an
 * application that imports by album — the album's whole group.
 */
export type ConfirmedImport =
  | { readonly files: readonly ImportFileRequest[] }
  | {
      readonly album: AlbumGroupRequest;
      readonly wholeDownload: JudgedDownload;
      /** Recheck the complete queue after the sender's final track reads. */
      readonly recheckQueue: () => Promise<string | undefined>;
    };

type Confirmation =
  | ({ readonly ok: true } & ConfirmedImport)
  | { readonly ok: false; readonly reason: string };

/** How many files one download may hold and still be checked. */
const maxCheckedFiles = 100;

function refusalReason(refusal: ImportRefusal): string {
  switch (refusal.kind) {
    case "existing_file":
      return downloadReasons.libraryHasFile;
    case "rejected":
      return downloadReasons.refused;
    case "no_space":
      return downloadReasons.noSpace;
    case "unverified_space":
      return downloadReasons.unverifiedSpace;
    case "absent":
    case "unmapped":
    case "stale":
      return downloadReasons.changed;
  }
}

/** The units — the episodes, or the one movie — a candidate is matched to. */
function matchedTo(units: KindUnits, candidate: ImportCandidate): readonly number[] | undefined {
  const mediaId = candidate.context.mediaId;
  if (mediaId === undefined) {
    return undefined;
  }
  const matched = units.ofImport(mediaId, candidate.context.episodeIds ?? []);
  return matched.length === 0 ? undefined : matched;
}

/**
 * Whether the library's own records show no file for any unit the files map
 * to. Read from the movie or episode records themselves, never from the scan:
 * the scan's existing-file marker is derived from fields neither supported
 * version sends. Only a record that says `hasFile: false` counts; one that
 * says nothing is a record that cannot confirm it.
 */
export async function libraryFileProblem(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  mediaId: number,
  mapped: readonly number[],
): Promise<string | undefined> {
  const files = await kindProfiles[kind].units.fileStates(adapter.client, mediaId, mapped);
  let cannotSay = false;
  for (const id of mapped) {
    const hasFile = files.get(id);
    if (hasFile === true) {
      return downloadReasons.libraryHasFile;
    }
    if (hasFile !== false) {
      cannotSay = true;
    }
  }
  return cannotSay ? downloadReasons.libraryCannotSay : undefined;
}

/**
 * The file as an import submits it: the instance's own decision, with no
 * correction, pinned to what that decision mapped it to when it was approved.
 */
function fileRequest(candidate: ImportCandidate, mediaId: number): ImportFileRequest {
  const context = candidate.context;
  const origin = originOf(context);
  // No correction: an `import` remedy imports exactly what the instance
  // itself decided, so the patch is empty. What it decided is pinned, so the
  // submission refuses a file the instance has since mapped elsewhere.
  return {
    origin,
    identity: context.fileIdentity,
    patch: {},
    approved: { mediaId, episodeIds: [...(context.episodeIds ?? [])] },
  };
}

/**
 * The library record a scoped download is for. Fetch it under the reservation
 * and keep that same answer for reporting. A download we cannot act on needs
 * the read only if it gets a result slot and has a separate title.
 */
export function downloadTarget(
  context: MediaContext,
  adapter: ApplicationAdapter,
  kind: TitleKind,
  scope: QueueScope | undefined,
  download: Download,
) {
  const { application, units } = kindProfiles[kind];
  const first = download.rows[0];
  const id = first && units.ofRow(first);
  if (!scope?.readTarget || id === undefined) return undefined;
  const read = scope.readTarget;
  let record: Promise<LibraryTitle | undefined> | undefined;
  const current = () => {
    record ??= read(adapter.client, id);
    return record;
  };
  const publishableId = (externalId: TitleId | undefined): externalId is TitleId =>
    externalId !== undefined &&
    canPublishTitleId(context, externalId) &&
    kindProfiles[scope.reportAs ?? kind].identity.schema.safeParse(externalId).success;
  let failedIdentity = false;
  return {
    // A failed mandatory read already has an action error. In status the
    // omitted entry gets a single warning instead of two for the same read.
    get failedIdentity() {
      return failedIdentity;
    },
    unit: units.claimKey(id),
    folder: folderTarget(application, scope.mediaId),
    // Monitoring the parent affects counts and search, not whether a
    // monitored child already in the library can be repaired.
    check: async () => {
      const target = await current().catch((error: unknown) => {
        failedIdentity = scope.reportAs !== undefined;
        throw error;
      });
      return (
        target !== undefined &&
        publishableId(target.externalId) &&
        kindProfiles[scope.reportAs ?? kind].library.held(target)
      );
    },
    async title() {
      if (!scope.reportAs || failedIdentity) return undefined;
      const target = await current();
      const externalId = target?.externalId;
      if (!publishableId(externalId)) return undefined;
      return namedTitle(
        scope.reportAs,
        externalId,
        target?.title === undefined ? undefined : publishedText(context, target.title),
      );
    },
  };
}

export type DownloadTarget = ReturnType<typeof downloadTarget>;

/**
 * What keeps two imports out of one movie, episode or album.
 *
 * `others` are the title's other downloads that are being imported, upstream
 * or by this process. `reserve` claims the import's targets for this download:
 * `media_fix` takes them, all or none, and `media_status`, which acts on
 * nothing, only asks whether another download holds one.
 */
export interface ImportGuard {
  readonly target?: DownloadTarget;
  readonly others: readonly Download[];
  readonly onFileCheck?: (exclusive: readonly string[], shared: readonly string[]) => void;
  /** Why the claim a fix would take is refused, where status consults it for a stuck download. */
  readonly claimRefusal?: string | undefined;
  /** Only a read-only judgement may reuse a whole queue from this call. */
  readonly snapshot?: QueueSnapshotRead | undefined;
  /**
   * Whether `others` came from a read of the title's whole queue. One cut
   * short by its bound cannot rule out another download for the same movie,
   * episode or album, so it refuses the import.
   */
  readonly complete: boolean;
  reserve(targets: readonly string[], shared?: readonly string[], blockedBy?: string): boolean;
}

/**
 * The claim key of one movie or episode an import into an application's
 * downloads is for: the key the unit's own kind claims it by.
 */
export function targetKey(application: MediaApplication, id: number): string {
  return kindProfiles[downloadKindOf(application)].units.claimKey(id);
}

/**
 * Whether another download being imported covers any of these units, or may.
 *
 * A row that names no unit is a normal answer — `QueueService.MapQueue` lists a
 * download it matched to no episode or album that way — and its import can
 * still be for any of them. One that is only waiting on this process's own
 * import holds its targets by its claim, so its rows are not guessed at.
 */
function coveredByOthers(
  units: KindUnits,
  mapped: readonly number[],
  others: readonly Download[],
): boolean {
  return others.some((other) =>
    other.rows.some((row) => {
      const unit = units.ofRow(row);
      return unit === undefined ? mayBeImporting(row) : mapped.includes(unit);
    }),
  );
}

/**
 * The downloads among these that are being imported, or may be, other than
 * this one. A download this process is importing counts whatever its rows say,
 * and one with any such row counts whatever its other rows say.
 */
export function importingOthers(
  context: MediaContext,
  downloads: readonly Download[],
  download: Download,
): Download[] {
  return downloads.filter(
    (other) =>
      other.key !== download.key &&
      (pendingAction(context, other) === "import" || other.rows.some(mayBeImporting)),
  );
}

/**
 * Confirms that a blocked import can be finished with no correction, or says
 * why not.
 *
 * Every check refuses rather than guesses, and the first refusal ends it: the
 * download's files are scanned through its first row; every file must be
 * matched to this title and importable as matched; no other download being
 * imported may cover what they map to, and no other fix may hold it; the
 * library's records must show no file for anything they map to; and each file
 * is re-decided by the
 * instance, which imports nothing, then checked for room together with the
 * others. Only then are the files an import would submit returned.
 */
async function confirmImport(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  mediaId: number,
  download: Download,
  guard: ImportGuard,
): Promise<Confirmation> {
  const { application, units } = kindProfiles[kind];
  if (mediaApplicationProfiles[application].importUnit === "album") {
    return confirmAlbumImport(adapter, kind, mediaId, download, guard);
  }
  const first = download.rows[0];
  if (first === undefined) {
    return { ok: false, reason: downloadReasons.filesNotFound };
  }
  const scanned = await scanTrackedDownload(
    adapter.client,
    application,
    { queueItemId: first.context.queueItemId, mediaId: first.context.mediaId },
    { offset: 0, pageSize: maxCheckedFiles },
  );
  if (scanned.status !== "ok") {
    return { ok: false, reason: downloadReasons.filesNotFound };
  }
  const scan = scanned.scan;
  if (scan.unmappable > 0) {
    return { ok: false, reason: downloadReasons.unidentifiedFiles };
  }
  // With every row identifiable, the only warning a scan carries is that it
  // stopped at its bound.
  if (scan.hasMore || (scan.warnings?.length ?? 0) > 0) {
    return { ok: false, reason: downloadReasons.tooManyFiles };
  }
  if (scan.items.length === 0) {
    return { ok: false, reason: downloadReasons.noFiles };
  }

  const mapped: number[] = [];
  for (const candidate of scan.items) {
    const targets = matchedTo(units, candidate);
    if (targets === undefined) {
      return { ok: false, reason: downloadReasons.unmatched };
    }
    if (candidate.context.mediaId !== mediaId) {
      return { ok: false, reason: downloadReasons.otherTitle };
    }
    if (!isImportable(candidate)) {
      return { ok: false, reason: downloadReasons.refused };
    }
    mapped.push(...targets);
  }

  if (!guard.complete) {
    return { ok: false, reason: downloadReasons.queueIncomplete };
  }
  if (coveredByOthers(units, mapped, guard.others)) {
    return { ok: false, reason: downloadReasons.targetImporting };
  }
  if (!guard.reserve(mapped.map((id) => units.claimKey(id)))) {
    return { ok: false, reason: downloadReasons.targetBeingFixed };
  }

  const held = await libraryFileProblem(adapter, kind, mediaId, mapped);
  if (held !== undefined) {
    return { ok: false, reason: held };
  }

  const destination = await readMediaFolder(adapter.client, application, mediaId);
  if (destination === undefined) {
    return { ok: false, reason: downloadReasons.noFolder };
  }

  let total = 0;
  const approved: ImportFileRequest[] = [];
  for (const candidate of scan.items) {
    const validated = await validateForImport(adapter.client, application, {
      retained: candidate.context,
      patch: {},
      destination,
    });
    if (validated.status !== "ok") {
      return { ok: false, reason: refusalReason(validated.refusal) };
    }
    // Pinned as the instance re-decided it just now, which the validation
    // has already held equal to what the scan mapped it to.
    approved.push(fileRequest(validated.validation.candidate, mediaId));
    const size = validated.validation.candidate.sizeBytes;
    if (size === undefined) {
      return { ok: false, reason: downloadReasons.unverifiedSpace };
    }
    total += size;
  }
  // Each file fits on its own; the import moves them together.
  const room = await checkFreeSpace(adapter.client, application, destination, total);
  if (room.status !== "sufficient") {
    return {
      ok: false,
      reason:
        room.status === "insufficient" ? downloadReasons.noSpace : downloadReasons.unverifiedSpace,
    };
  }
  return { ok: true, files: approved };
}

/** Why the album import adapter refused a group, as the one sentence a download is explained with. */
export function albumRefusalReason({ code, remediation }: ToolError): string {
  if (remediation === sourcePathRemediation) return downloadReasons.unclearPaths;
  if (remediation === operatorRemediations.tracks) return downloadReasons.tracksUnknown;
  if (remediation === operatorRemediations.size) return downloadReasons.unverifiedSpace;
  switch (code) {
    case "upstream_rejection":
      return downloadReasons.refused;
    case "conflict":
      return downloadReasons.mappingChanged;
    default:
      return downloadReasons.changed;
  }
}

/**
 * Confirms a blocked import into an application that imports by album, or
 * says why not.
 *
 * The download is one queue entry, so one album, by the time this runs. Its
 * files — its own rows; the rows the application adds for tracks the library
 * already holds are context only and are never carried — must be no more than
 * one import names, each importable with no correction, mapped to that album
 * of this title, to the release the album selects, and to tracks the library
 * holds no file for on any of the album's releases. No other download being
 * imported, and no other fix, may hold the album. Then the album's whole group
 * is reprocessed exactly as the import would carry it, by the guard the album
 * import adapter applies again immediately before it sends — the held tracks
 * read here among what it holds unchanged, and the download holding no file
 * the judgement did not see — and the files are checked for room together.
 */
async function confirmAlbumImport(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  mediaId: number,
  download: Download,
  guard: ImportGuard,
): Promise<Confirmation> {
  const { application, units } = kindProfiles[kind];
  const client = adapter.client;
  const first = download.rows[0];
  const albumId = first === undefined ? undefined : units.ofRow(first);
  if (first === undefined || albumId === undefined || download.verbatimIdentity === undefined) {
    return { ok: false, reason: downloadReasons.filesNotFound };
  }
  const wholeDownload = { row: first, verbatimIdentity: download.verbatimIdentity, mayBeImporting };
  const scanned = await scanTrackedDownload(
    client,
    application,
    { queueItemId: first.context.queueItemId, mediaId, expected: wholeDownload },
    { offset: 0, pageSize: maxCheckedFiles },
  );
  if (scanned.status !== "ok") {
    return { ok: false, reason: downloadReasons.changed };
  }
  const scan = scanned.scan;
  if (scan.unmappable > 0) {
    return { ok: false, reason: downloadReasons.unidentifiedFiles };
  }
  if (scan.hasMore || (scan.warnings?.length ?? 0) > 0 || scan.items.length > maxBulkItems) {
    return { ok: false, reason: downloadReasons.tooManyFiles };
  }
  const [named] = scan.items;
  if (named === undefined) {
    return { ok: false, reason: downloadReasons.noFiles };
  }
  const releaseId = named.context.releaseId;
  if (releaseId === undefined) {
    return { ok: false, reason: downloadReasons.unmatchedTrack };
  }
  for (const { context } of scan.items) {
    if ((context.trackIds?.length ?? 0) === 0) {
      return { ok: false, reason: downloadReasons.unmatchedTrack };
    }
    if (context.mediaId !== mediaId || context.albumId !== albumId) {
      return { ok: false, reason: downloadReasons.otherTitle };
    }
    if (context.releaseId !== releaseId) {
      return { ok: false, reason: downloadReasons.otherRelease };
    }
  }
  if (!scan.items.every(isImportable)) {
    return { ok: false, reason: downloadReasons.refused };
  }

  if (!guard.complete) {
    return { ok: false, reason: downloadReasons.queueIncomplete };
  }
  if (coveredByOthers(units, [albumId], guard.others)) {
    return { ok: false, reason: downloadReasons.albumImporting };
  }
  if (
    !guard.target &&
    !guard.reserve([units.claimKey(albumId)], [folderTarget(application, mediaId)])
  ) {
    return { ok: false, reason: downloadReasons.albumBeingFixed };
  }

  const tracks = scan.items.flatMap((candidate) => candidate.context.trackIds ?? []);
  const held = await readHeldTracks(client, application, albumId, mediaId, releaseId, tracks);
  if (held.status !== "ok") {
    return {
      ok: false,
      reason:
        held.status === "too_many_releases"
          ? downloadReasons.tooManyReleases
          : downloadReasons.tracksUnknown,
    };
  }
  if (held.reading.selected !== releaseId) {
    return { ok: false, reason: downloadReasons.otherRelease };
  }
  if (tracks.some((track) => held.reading.held.has(track))) {
    return { ok: false, reason: downloadReasons.trackHasFile };
  }

  const destination = await readMediaFolder(client, application, mediaId);
  if (destination === undefined) {
    return { ok: false, reason: downloadReasons.noFolder };
  }
  const album: AlbumGroupRequest = {
    albumId,
    held: heldKey(held.reading),
    // Exactly what the application itself decided: no correction.
    members: scan.items.map(({ context }) => ({
      origin: originOf(context),
      identity: context.fileIdentity,
      downloadIdentity: context.downloadIdentity,
      sizeBytes: context.sizeBytes,
      inspected: context.selected,
      revision: context.revision,
      patch: {
        mediaId,
        albumId,
        releaseId,
        trackIds: [...(context.trackIds ?? [])],
      },
    })),
  };
  // The download was judged whole, so a file it holds now that was not judged
  // refuses, whatever it maps to.
  const validated = await validateAlbumImport(client, application, [album], {
    wholeDownload,
  });
  if (validated.status !== "ok") {
    return { ok: false, reason: albumRefusalReason(validated.error) };
  }
  const files = importFileTargets(application, validated.sourceFiles);
  // Observe the blockers before the reservation can make us one of them.
  guard.onFileCheck?.(files.exclusive, files.shared);
  if (!guard.reserve(files.exclusive, files.shared)) {
    return { ok: false, reason: downloadReasons.sourceInUse };
  }
  let total = 0;
  for (const member of album.members) {
    if (member.sizeBytes === undefined) {
      return { ok: false, reason: downloadReasons.unverifiedSpace };
    }
    total += member.sizeBytes;
  }
  const room = await checkFreeSpace(client, application, destination, total);
  if (room.status !== "sufficient") {
    return {
      ok: false,
      reason:
        room.status === "insufficient" ? downloadReasons.noSpace : downloadReasons.unverifiedSpace,
    };
  }
  return {
    ok: true,
    album,
    wholeDownload,
    recheckQueue: () => extentProblem(adapter, application, mediaId, download, true),
  };
}

/** The origin a candidate's file is found again through, as the scan retained it. */
function originOf(context: ImportCandidate["context"]): CandidateOrigin {
  return {
    sourceKind: context.sourceKind,
    queueItemId: context.queueItemId,
    scanMediaId: context.scanMediaId,
    seasonNumber: context.seasonNumber,
    mediaId: context.queueMediaId,
  };
}

/** A whole download with multiple rows cannot be acted on automatically. */
export function multiEntryReason(
  download: Download,
  classified: Classification,
): string | undefined {
  const first = download.rows[0];
  if (
    download.rows.length <= 1 ||
    !first ||
    profileFor(first.application).downloadScope.kind !== "download" ||
    classified.state !== "stuck"
  )
    return undefined;
  return classified.remedy === "none" ? classified.reason : downloadReasons.severalEntries;
}

/**
 * A download's state and remedy, decided the one way both `media_status` and
 * `media_fix` decide it.
 *
 * An `import` is never reported or applied on the classifier's word alone: it
 * is confirmed here against the files and the library first, and any refusal
 * makes the remedy `none` with the reason it was refused. An upstream failure
 * while confirming is thrown, so each caller decides what a failed check means
 * for its own result.
 */
export async function judgeDownload(
  adapter: ApplicationAdapter,
  kind: TitleKind,
  mediaId: number,
  download: Download,
  pending: PendingAction | undefined,
  guard: ImportGuard,
): Promise<Judgement> {
  const classified = classifyDownload(download, pending);
  const application = kindProfiles[kind].application;
  const manual = multiEntryReason(download, classified);
  if (manual !== undefined) return { state: "stuck", remedy: "none", reason: manual };
  if (classified.state === "stuck" && guard.claimRefusal !== undefined) {
    return { state: "stuck", remedy: "none", reason: guard.claimRefusal };
  }
  if (classified.state !== "stuck" || classified.remedy === "none") {
    return classified;
  }
  // Where acting on an entry acts on its whole download, the entries it acts
  // through are claimed with it — consulted only, by a caller that acts on
  // nothing — and held while its outcome is pending, so an entry that comes
  // back under another download identifier is not acted on a second time.
  if (profileFor(application).downloadScope.kind === "download") {
    const { shared, blockedBy } = sourceBarriers(application, classified.remedy);
    const exclusive = [download.key, ...download.rows.map(queueEntryKey)];
    const sharedTargets = [shared];
    const target = guard.target;
    if (target) {
      sharedTargets.push(target.folder);
      // Replacements can proceed together. Only imports write the album.
      (classified.remedy === "import" ? exclusive : sharedTargets).push(target.unit);
    }
    if (!guard.reserve(exclusive, sharedTargets, blockedBy)) {
      return { state: "stuck", remedy: "none", reason: downloadReasons.sourceInUse };
    }
    if (target && !(await target.check())) {
      return { state: "stuck", remedy: "none", reason: downloadReasons.albumUnavailable };
    }
  }
  const extent = await extentProblem(
    adapter,
    application,
    mediaId,
    download,
    classified.remedy === "import",
    guard.snapshot,
  );
  if (extent !== undefined) {
    return { state: "stuck", remedy: "none", reason: extent };
  }
  if (classified.remedy !== "import") {
    return classified;
  }
  const confirmed = await confirmImport(adapter, kind, mediaId, download, guard);
  if (!confirmed.ok) {
    return { state: "stuck", remedy: "none", reason: confirmed.reason };
  }
  const { ok: _ok, ...submitted } = confirmed;
  return { state: "stuck", remedy: "import", reason: downloadReasons.importable, ...submitted };
}

/**
 * Whether a download, where acting on one of its queue entries acts on the
 * whole download, is one entry of this title's, or why it is not.
 *
 * Its extent is read from one read of the whole queue, never from the
 * title's own rows, since one download can cover several albums of several
 * artists. A download of several entries, or one whose entry's id another
 * entry also carries, is left to be resolved directly. One the read cannot
 * show whole, or that names no download to look for, is left alone, and so is
 * one whose entry there is no longer exactly the row judged — the same id,
 * the same download, filed under the same artist and album — since acting on
 * that id would act on whatever download it names now. One that is now in
 * another state, or reports another tracked status, than the row its remedy
 * was chosen from is left alone too. Where the application acts on one row
 * alone, nothing is read.
 */
async function extentProblem(
  adapter: ApplicationAdapter,
  application: MediaApplication,
  mediaId: number,
  download: Download,
  importing: boolean,
  readSnapshot: QueueSnapshotRead = (activity) => readQueueSnapshot(adapter.client, activity),
): Promise<string | undefined> {
  const activity = profileFor(application);
  if (activity.downloadScope.kind !== "download") {
    return undefined;
  }
  const [row, ...more] = download.rows;
  if (more.length > 0) {
    return downloadReasons.severalEntries;
  }
  const identity = row?.origin?.downloadIdentity;
  if (row === undefined || identity === undefined) {
    return downloadReasons.extentUnread;
  }
  const snapshot = await readSnapshot(activity);
  if (snapshot.status !== "complete") {
    return downloadReasons.extentUnread;
  }
  const entries = snapshot.rows.filter(
    (entry) => entry.downloadIdentity === identity || entry.queueItemId === row.context.queueItemId,
  );
  const [entry] = entries;
  if (entries.length > 1) {
    return downloadReasons.severalEntries;
  }
  const problem = entryProblem(entry, row, mediaId, download.verbatimIdentity);
  if (problem !== undefined) return problem;
  if (importing && entry?.verbatimIdentity !== undefined) {
    const expected = { row, verbatimIdentity: entry.verbatimIdentity, mayBeImporting };
    if (snapshot.rows.some((other) => other !== entry && other.competesWith(expected))) {
      return downloadReasons.albumImporting;
    }
  }
  return undefined;
}

function entryProblem(
  entry: QueueSnapshotRow | undefined,
  row: QueueItem,
  mediaId: number | undefined,
  verbatimIdentity: string | undefined,
): string | undefined {
  // Exactly as written in both reads: an identifier that changed only in its
  // spacing names another download.
  if (
    entry === undefined ||
    entry.queueItemId !== row.context.queueItemId ||
    entry.downloadIdentity !== row.origin?.downloadIdentity ||
    entry.verbatimIdentity === undefined ||
    entry.verbatimIdentity !== verbatimIdentity
  ) {
    return downloadReasons.extentUnread;
  }
  // Check the acted-on entry first. For an import, the only other states
  // that matter are those of entries competing for this album.
  let current: QueueItem;
  try {
    current = entry.item();
    if (
      entry.mediaId() !== mediaId ||
      current.album === undefined ||
      current.album.id !== row.album?.id
    ) {
      return downloadReasons.extentUnread;
    }
  } catch {
    return downloadReasons.extentUnread;
  }
  if (!sameQueueState(row, current)) {
    return downloadReasons.stateChanged;
  }
  return undefined;
}

/**
 * The claim of one queue entry a download acts through, held beside the
 * download's own, so an entry that comes back under another download
 * identifier is still the entry an earlier action holds.
 */
function queueEntryKey(row: QueueItem): string {
  return entryTarget(row.application, row.context.queueItemId);
}

function entryTarget(application: string, queueItemId: number): string {
  return `${application}\u0000entry:${queueItemId}`;
}

/**
 * A replacement deletes a download without listing its files. Distinct
 * queue entries and download ids can still refer to the same files. Each
 * side shares a marker with its peers and checks the opposite one first.
 */
export function sourceBarriers(
  application: ApplicationAdapter["application"],
  action: PendingAction,
) {
  const imports = `${application}\u0000imports`;
  const replacements = `${application}\u0000replacements`;
  return action === "import"
    ? { shared: imports, blockedBy: replacements }
    : { shared: replacements, blockedBy: imports };
}

/** Keep both identities: a queue entry can be refiled, or a download relisted. */
export function importSourceTargets(
  application: MediaApplication,
  queueItemId: number,
  identity: string,
): string[] {
  return [entryTarget(application, queueItemId), keyOf(application, identity, queueItemId).key];
}

/**
 * The queue rows a title has, as its kind scopes them. A kind that scopes none
 * has every row filed under the title's own record where it owns its
 * application's downloads, and otherwise none.
 */
export function queueScopeOf(kind: TitleKind, title: LibraryTitle): QueueScope | undefined {
  const scoped = kindProfiles[kind].queueScope;
  if (scoped !== undefined) {
    return scoped(title);
  }
  return ownsDownloads(kind) ? ownRows(title) : undefined;
}

function allImportFiles(application: MediaApplication) {
  return `${application}\u0000import-files`;
}

/** An unknown file key needs every source, including those of keyed imports. */
export function importFileTargets(
  application: MediaApplication,
  files: readonly string[] | undefined,
) {
  const marker = allImportFiles(application);
  return files === undefined
    ? { exclusive: [marker], shared: [] }
    : { exclusive: files.map((digest) => `${application}\u0000file:${digest}`), shared: [marker] };
}

export function importDeletionAdvice(
  write: TitleWrite | undefined,
  application: MediaApplication,
  albumId: number,
): string | undefined {
  if (write?.overlapsFileDeletion()) {
    return "Wait for file deletion to finish and check the source and destination before retrying the import.";
  }
  if (
    write?.overlapsRecordDeletion(
      sourceBarriers(application, "import").shared,
      kindProfiles.album.units.claimKey(albumId),
    )
  ) {
    return "Wait for record deletion to finish and check the artist and album before retrying the import.";
  }
  return undefined;
}

const blockedChanges =
  "replacements, destructive queue deletions, all artist removals, removal of this album and removal of other albums with their files";

export const albumRestartRemediation = `An unanswered album import holds its album and files and blocks ${blockedChanges} until this server restarts. Ask the operator to verify that the request can no longer start an import and that all imports have ended before restarting.`;

type PendingContext = Pick<MediaContext, "claims" | "clock"> & {
  /** A batch checks each pending outcome at most once, even at capacity. */
  readonly checked?: WeakSet<PendingOutcome>;
};

/** Acquire the owner and all source markers together, without yielding. */
function claimSources(
  claims: MediaContext["claims"],
  owner: string,
  exclusive: readonly string[],
  shared: readonly string[],
  blockedBy: string | undefined,
) {
  const attempt = claims.tryClaim(owner);
  if (attempt !== "claimed") return attempt;
  if (
    (blockedBy === undefined || !claims.targetHeldByOther(owner, blockedBy)) &&
    claims.tryClaimTargets(owner, exclusive, shared)
  ) {
    return "claimed";
  }
  claims.release(owner);
  return "held";
}

/**
 * Hold the album and its source files through an explicit import. Sibling imports
 * can share the artist folder and the same tracked source.
 * Only contention or exhausted capacity warrants checking pending commands.
 */
export async function reserveImportTarget(
  context: PendingContext,
  adapter: ApplicationAdapter,
  target: string,
  shared: readonly string[],
  files: readonly string[] = [],
  blockedBy?: string,
): Promise<{ ok: true; owner: string } | { ok: false; error: MediaError | undefined }> {
  const { claims } = context;
  const exclusive = [target, ...files];
  const owner = `${target}\u0000import`;
  const reserve = () => claimSources(claims, owner, exclusive, shared, blockedBy);
  const conflicts = blockedBy === undefined ? exclusive : [...exclusive, blockedBy];
  let attempt = reserve();
  if (attempt === "held") {
    await refreshPending(context, adapter, undefined, conflicts, shared);
    attempt = reserve();
  }
  // Capacity can fill while a targeted refresh is in flight. Refresh
  // the application's holders once, even when the original blocker changed.
  if (attempt === "full") {
    await refreshPending(context, adapter);
    attempt = reserve();
  }
  // Capture the refusal and its actual blockers in the same turn.
  if (attempt === "claimed") return { ok: true, owner };
  return {
    ok: false,
    error:
      sourceConflict(claims, conflicts, shared) ??
      (attempt === "full" ? capacityConflict(claims, adapter.application) : undefined),
  };
}

/**
 * A missing queue entry or unreadable success is a reply. A proxy can send
 * a 500 while the original DELETE is still in flight.
 */
export function hasReplacementReply(error: unknown): boolean {
  if (!isUpstreamError(error)) return false;
  if (error.kind === "not-found") return true;
  const { status } = error;
  return (
    error.kind === "unexpected-response" && status !== undefined && status >= 200 && status < 300
  );
}

/** A bulk deletion can still be using paths it loaded before an album
 * moved. No later preview or artist read proves the paths are disjoint. */
export function libraryFileBarrier(application: ApplicationAdapter["application"]): string {
  return `${application}\u0000library-files`;
}

/**
 * All artist deletions and any request to delete files must exclude all
 * imports. Album membership can change and an import source can be anywhere.
 * Share the replacement barrier so independent deletions can still proceed
 * in the same batch.
 */
export function reserveLibraryRemoval(
  context: PendingContext,
  adapter: ApplicationAdapter,
  target: string,
  excludeAllImports: boolean,
  album?: { readonly key: string; readonly folder: string },
) {
  const barriers = excludeAllImports ? sourceBarriers(adapter.application, "replace") : undefined;
  const shared = barriers ? [barriers.shared] : [];
  const exclusive: string[] = [];
  const files = libraryFileBarrier(adapter.application);
  if (album) {
    shared.push(album.folder);
    exclusive.push(album.key, membershipTarget(target));
    if (excludeAllImports) exclusive.push(files);
  } else {
    // Record deletions can share this marker with each other, including
    // when the caller names multiple records in a single batch.
    shared.push(files);
  }
  return reserveImportTarget(context, adapter, target, shared, exclusive, barriers?.blockedBy);
}

/** A gateway can answer before the application finishes the write, even with a 500. */
export function removalMayStillRun(error: unknown): boolean {
  if (!isUpstreamError(error)) return true;
  return (
    error.kind === "timeout" ||
    error.kind === "unavailable" ||
    error.status === 404 ||
    error.status === 408 ||
    (error.status !== undefined && error.status >= 500)
  );
}

export const pendingRemovalConflict: MediaError = {
  code: "conflict",
  message: "An earlier album removal may still be running.",
  recoverable: false,
  remediation:
    "An unanswered album removal holds its album and artist folder until this server restarts. Ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server.",
};

export const pendingFileRemoval: MediaError = {
  code: "conflict",
  message: "An unanswered album removal may still delete files.",
  recoverable: false,
  remediation:
    "An unanswered album removal blocks library file changes and imports until this server restarts. Ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server.",
};

/** Hold both album identities and share the artist folder. Only a file deletion needs
 * the global source barrier. Release in finally, even when retain was called. */
export async function reserveAlbumRemoval(
  context: PendingContext,
  adapter: ApplicationAdapter,
  metadataId: string,
  album: {
    readonly id: number;
    readonly parent: { readonly id: number; readonly externalId: string };
  },
  deleteFiles: boolean,
) {
  const { claims } = context;
  const { application } = adapter;
  const key = titleLockKey("album", metadataId);
  const folder = folderTarget(application, album.parent.id);
  const target = kindProfiles.album.units.claimKey(album.id);
  const held = await reserveLibraryRemoval(context, adapter, target, deleteFiles, { key, folder });
  if (!held.ok) return { ok: false as const, error: held.error ?? stillRunningError("album") };
  const { owner } = held;
  let active = true;
  return {
    ok: true as const,
    owner,
    retain(deletion?: FileDeletion) {
      if (!active) return;
      const request: PendingAlbumRemoval = { action: "remove", application };
      if (deletion) {
        claims.markPending(owner, { ...request, files: deletionTarget(deletion) });
      } else {
        claims.markPending(owner, request, [
          sourceBarriers(application, "replace").shared,
          libraryFileBarrier(application),
        ]);
      }
      active = false;
    },
    release() {
      if (active) claims.release(owner);
      active = false;
    },
  };
}

const activeRemovalConflict: MediaError = {
  code: "conflict",
  message: "An album removal is in progress.",
  recoverable: true,
  remediation: "Wait for the removal to finish before retrying.",
};

/** The removal alone takes the album's MusicBrainz key in the download claims. */
export function removalPending(
  claims: MediaContext["claims"],
  key: string,
): MediaError | undefined {
  for (const holder of claims.blockingClaims([key], [])) {
    return (holder.pending && recoveryFor(holder.pending)) ?? activeRemovalConflict;
  }
  return undefined;
}

function membershipTarget(local: string): string {
  return `${local}\u0000membership`;
}

/** A moved album can be under a different artist lock. Exclude removals
 * during the membership decision, even for a no-op. Imports can coexist. */
export function reserveAlbumMembership(claims: MediaContext["claims"], local: string) {
  const key = membershipTarget(local);
  const release = claims.tryShareTarget(key);
  return release ? { release } : { error: sourceConflict(claims, [key]) ?? activeRemovalConflict };
}

/** Recheck the metadata key at dispatch. A new artist can also be
 * created over the destination of an unanswered bulk deletion. */
export function reserveMusicAdd(
  claims: MediaContext["claims"],
  adapter: ApplicationAdapter,
  write: TitleWrite,
  destination: AddDestination,
) {
  if (destination.albumKey) {
    const pending = removalPending(claims, destination.albumKey);
    if (pending) return pending;
  }
  const bulk = claims.pendingForTarget(libraryFileBarrier(adapter.application));
  if (
    bulk?.action === "remove" &&
    bulk.files &&
    destinationConflict(bulk.files, addTarget(destination))
  ) {
    return pendingFileRemoval;
  }
  return write.reserveAdd(destination);
}

export const unansweredReplacement = {
  recoverable: false,
  remediation:
    "An unanswered replacement or queue deletion holds its download and blocks album imports until this server restarts. Ask the operator to verify that no outstanding replacement or queue deletion can still delete files and all imports have finished before restarting.",
} as const;

/**
 * What to do about an import or a replacement that got no usable answer. This
 * server can stop holding the download without having learned the outcome, and
 * the download's state does not show it either, so only the operator settles it.
 * It covers the whole call: another download's reason may say to try later.
 */
export const unknownFix = {
  recoverable: false,
  remediation:
    "The outcome of a fix is unknown. Do not call media_fix for this title again until " +
    "this server's operator has checked what became of it.",
} as const;

/** The same where only a restart ends a hold, whichever changes were left unanswered. */
export const restartFix = {
  recoverable: false,
  remediation:
    "An unanswered change blocks other changes until this server restarts. Ask this server's " +
    "operator to verify that all imports have ended and that no outstanding request can still " +
    "start an import, change records or delete files before restarting it.",
} as const;

function isUnansweredReplacement(claimed: PendingOutcome | undefined): boolean {
  return (
    claimed?.action === "replace" &&
    claimed.albumReplyAt === undefined &&
    isMediaApplication(claimed.application) &&
    profileFor(claimed.application).downloadScope.kind === "download"
  );
}

function recoveryFor(claim: PendingOutcome): MediaError | undefined {
  if (claim.action === "remove") return claim.files ? pendingFileRemoval : pendingRemovalConflict;
  if (isUnansweredReplacement(claim)) {
    return {
      code: "conflict",
      message:
        "An unanswered replacement or queue deletion holds its download and blocks album imports.",
      ...unansweredReplacement,
    };
  }
  if (retryMissingCommandAt.has(claim)) {
    return {
      code: "conflict",
      message: `An album import still holds its files and blocks ${blockedChanges} because its command record is missing.`,
      recoverable: true,
      remediation:
        "Retry in a minute. If the import command record stays missing, ask the operator to verify that all imports have finished and no outstanding request can start another import before restarting this server.",
    };
  }
  if (
    claim.action === "import" &&
    claim.commandId === undefined &&
    claim.albumReplyAt === undefined &&
    isMediaApplication(claim.application) &&
    profileFor(claim.application).downloadScope.kind === "download"
  ) {
    return {
      code: "conflict",
      message: `An unanswered album import holds its files and blocks ${blockedChanges}.`,
      recoverable: false,
      remediation: albumRestartRemediation,
    };
  }
  return undefined;
}

/** A lost reply takes priority over a missing command that may reappear. */
export function sourceConflict(
  claims: MediaContext["claims"],
  targets: readonly string[],
  shared?: readonly string[],
): MediaError | undefined {
  let missing: MediaError | undefined;
  for (const [, claim] of claims.pending(targets, shared)) {
    const error = recoveryFor(claim);
    if (error && !error.recoverable) return error;
    missing ??= error;
  }
  return missing;
}

/**
 * A single active or normally settling slot can clear capacity. Do not
 * recommend restarting for an unrelated write while that is possible.
 */
function capacityConflict(
  claims: MediaContext["claims"],
  application: ApplicationAdapter["application"],
): MediaError | undefined {
  const holders = claims.pending().filter(([, claim]) => claim.application === application);
  if (holders.length !== claims.capacityPerApplication) return undefined;
  let recovery: MediaError | undefined;
  for (const [, holder] of holders) {
    const error = recoveryFor(holder);
    if (!error) return undefined;
    // A reappearing command could free a slot even alongside lost replies.
    if (!recovery || error.recoverable) recovery = error;
  }
  return (
    recovery && {
      ...recovery,
      message: "All write slots for this application are held by unresolved requests.",
    }
  );
}

/** Why a claim is refused, telling a full map that frees itself from one only a restart does. */
export function claimReason(
  claims: MediaContext["claims"],
  application: MediaApplication,
  refusal: ClaimRefusal,
): string {
  return refusal === "full" && capacityConflict(claims, application)?.recoverable === false
    ? downloadReasons.fixesUnanswered
    : claimReasons[refusal];
}

/** Reserve both identities and the replacement marker in one synchronous step. */
export function reserveQueueRemoval(
  claims: MediaContext["claims"],
  application: MediaApplication,
  queueItemId: number,
  identity: string,
): { ok: true; owner: string } | { ok: false; error: MediaError | undefined } {
  const owner = keyOf(application, identity, queueItemId).key;
  const targets = [owner, entryTarget(application, queueItemId)];
  const { shared, blockedBy } = sourceBarriers(application, "replace");
  const attempt = claimSources(claims, owner, targets, [shared], blockedBy);
  if (attempt === "claimed") return { ok: true, owner };
  return {
    ok: false,
    error:
      sourceConflict(claims, [...targets, blockedBy]) ??
      (attempt === "full" ? capacityConflict(claims, application) : undefined),
  };
}

// A long fix can resume past files it already found reserved. A hint only
// defers a scan. It can never authorize a write. Keep at most one queue's
// worth per workflow, without retaining file names or whole queue rows.
export interface FileHold {
  readonly key: string;
  readonly blockers: readonly BlockingClaim[];
  state: "staged" | "published" | "finished";
  readonly retryAt: number;
}
const fileHolds = new WeakMap<MediaContext["claims"], Map<string, FileHold>>();
const fileHoldIdleMs = 60 * 60 * 1000;

function fileHoldKey(download: Download): string {
  const row = download.rows[0];
  return JSON.stringify([
    download.key,
    download.verbatimIdentity,
    row?.context.queueItemId,
    row?.context.mediaId,
    row?.album?.id,
    row?.evidence.status,
    row?.evidence.trackedState,
    row?.evidence.trackedStatus,
  ]);
}

/** Stage the newest scan immediately, even if the pass finishes out of order. */
export function rememberFileHold(
  { claims, clock }: MediaContext,
  observed: FileHold[] | undefined,
  download: Download,
  exclusive: readonly string[],
  shared: readonly string[],
): void {
  const key = fileHoldKey(download);
  const holds = fileHolds.get(claims) ?? new Map<string, FileHold>();
  const prior = holds.get(key);
  if (!observed && !prior) return;
  // Distinct acquisitions are bounded by the application's claim limit.
  const blockers = [...claims.blockingClaims(exclusive, shared)];
  // Status never publishes progress. Preserve a concurrent fix's work
  // if status confirms exactly the same blockers.
  if (
    !observed &&
    prior &&
    blockers.length === prior.blockers.length &&
    blockers.every((holder, i) => holder === prior.blockers[i])
  )
    return;
  holds.delete(key);
  if (!observed || !blockers.length) return;
  const hold: FileHold = {
    key,
    blockers,
    state: "staged",
    retryAt: clock.elapsedMs() + fileHoldIdleMs,
  };
  if (holds.size >= defaultScanLimit) {
    const oldest = holds.keys().next().value;
    if (oldest !== undefined) holds.delete(oldest);
  }
  holds.set(key, hold);
  fileHolds.set(claims, holds);
  observed.push(hold);
}

function liveHold(hold: FileHold, now: number): boolean {
  return hold.retryAt > now && hold.blockers.some((holder) => holder.current());
}

/**
 * Publish progress only when a fix needs another batch. Identity orders
 * observations even with a frozen clock. Renewal also replaces the object
 * so a concurrent pass cannot clear progress it never used.
 */
export function finishFileChecks(
  { claims, clock }: MediaContext,
  observed: readonly FileHold[],
  interrupted: boolean,
): void {
  const holds = fileHolds.get(claims);
  if (!holds) return;
  const now = clock.elapsedMs();
  for (const hold of observed) {
    if (holds.get(hold.key) !== hold) continue;
    if (!liveHold(hold, now) || (!interrupted && hold.state === "staged")) {
      holds.delete(hold.key);
    } else if (interrupted) {
      holds.delete(hold.key);
      holds.set(hold.key, { ...hold, state: "published", retryAt: now + fileHoldIdleMs });
    } else {
      // A concurrent pass already using this observation can still renew
      // it until a fresh scan supersedes it. New passes must check again.
      hold.state = "finished";
    }
  }
}

function cachedHold(context: MediaContext, download: Download) {
  const prior = fileHolds.get(context.claims)?.get(fileHoldKey(download));
  return prior?.state === "published" && liveHold(prior, context.clock.elapsedMs())
    ? prior
    : undefined;
}

export type FileHoldExtent = (download: Download) => string | undefined;

/**
 * A focused queue can hide siblings under another album or artist. Index
 * one whole queue by both identifiers for every cached check in this call.
 * This read can only defer work. Writes still check their own fresh queue.
 */
export async function fileHoldExtent(
  context: MediaContext,
  downloads: readonly Download[],
  snapshot: QueueSnapshotRead,
): Promise<FileHoldExtent | undefined> {
  if (!fileHolds.get(context.claims)?.size) return undefined;
  const first = downloads.find((download) => cachedHold(context, download))?.rows[0];
  if (!first) return undefined;
  const unread = () => downloadReasons.extentUnread;
  let whole: QueueSnapshot;
  try {
    whole = await snapshot(profileFor(first.application));
  } catch {
    return unread;
  }
  if (whole.status !== "complete") return unread;
  const entries = new Map<number | string, QueueSnapshotRow | null>();
  for (const row of whole.rows) {
    for (const key of [row.queueItemId, row.downloadIdentity]) {
      if (key !== undefined) entries.set(key, entries.has(key) ? null : row);
    }
  }
  return (download) => {
    const row = download.rows[0];
    const identity = row?.origin?.downloadIdentity;
    if (!row || !identity) return unread();
    const byId = entries.get(row.context.queueItemId);
    const byDownload = entries.get(identity);
    if (byId === null || byDownload === null || (byId && byDownload && byId !== byDownload)) {
      return downloadReasons.severalEntries;
    }
    return entryProblem(byId, row, row.context.mediaId, download.verbatimIdentity);
  };
}

function fileRecovery(hold: FileHold): MediaError | undefined {
  let missing: MediaError | undefined;
  for (const holder of hold.blockers) {
    if (!holder.current() || !holder.pending) continue;
    const error = recoveryFor(holder.pending);
    if (error && !error.recoverable) return error;
    missing ??= error;
  }
  return missing;
}

/**
 * Decide independently whether a download can make progress and whether
 * it needs operator intervention. Even a temporary hold can otherwise use
 * the same ten result slots on every retry.
 */
export function downloadConflict(
  context: MediaContext,
  download: Download,
  extent?: FileHoldExtent,
  observed?: FileHold[],
) {
  const { claims } = context;
  const [first] = download.rows;
  if (!first || !isMediaApplication(first.application)) return undefined;
  const { application } = first;
  if (profileFor(application).downloadScope.kind !== "download") return undefined;

  const classified = classifyDownload(download, undefined);
  const direct = [download.key, ...download.rows.map(queueEntryKey)];
  const refusal = claims.refusal(download.key);
  const directHeld =
    refusal === "held" || direct.some((target) => claims.targetHeldByOther(download.key, target));
  if (classified.state !== "stuck" || classified.remedy === "none" || download.rows.length > 1) {
    if (!directHeld) return undefined;
    const error = sourceConflict(claims, direct);
    if (error || classified.state === "stuck") return { error, reason: claimReasons.held };
    return undefined;
  }

  // A missing command can hold the entry while a different unanswered
  // import permanently blocks the replacement. Check both before advising.
  const { blockedBy } = sourceBarriers(application, classified.remedy);
  const targets = [blockedBy, ...direct];
  const shared: string[] = [];
  const units = kindProfiles.album.units;
  const albumId = units.ofRow(first);
  const album = albumId === undefined ? undefined : units.claimKey(albumId);
  let file: FileHold | undefined;
  // The library reservation can preempt the scan. Account for holds here
  // too so blocked albums never consume the entire batch on every retry.
  if (first.context.mediaId !== undefined)
    shared.push(folderTarget(application, first.context.mediaId));
  if (classified.remedy === "import") {
    if (album) targets.push(album);
    shared.push(allImportFiles(application));
    if (extent) file = cachedHold(context, download);
  } else if (album) {
    shared.push(album);
  }
  const held = targets.some((target) => claims.targetHeldByOther(download.key, target, shared));
  if (!directHeld && !held && !file && refusal !== "full") return undefined;
  // A reservation on the whole album could have preempted the scan.
  // Only count a cached hold as used when it actually saved a file check.
  if (file && extent) {
    const manual = extent(download);
    if (manual !== undefined) {
      if (directHeld) return { error: sourceConflict(claims, direct), reason: claimReasons.held };
      return { manual: true, reason: manual, error: undefined };
    }
    if (!directHeld && !held && !refusal) observed?.push(file);
  }
  const other = directHeld || held ? sourceConflict(claims, targets, shared) : undefined;
  const fileError = file && fileRecovery(file);
  const error =
    (fileError && !fileError.recoverable ? fileError : (other ?? fileError)) ??
    (refusal === "full" ? capacityConflict(claims, application) : undefined);
  if (directHeld) return { error, reason: claimReasons.held };
  if (!held && !file && !error) return undefined;
  const full = refusal === "full" ? claimReason(claims, application, refusal) : undefined;
  // A slot that frees later does not help a download held until a restart.
  const reason =
    full !== undefined && (full !== claimReasons.full || error?.recoverable !== false)
      ? full
      : classified.remedy === "import" && album && claims.targetHeldByOther(download.key, album)
        ? downloadReasons.albumBeingFixed
        : downloadReasons.sourceInUse;
  return { error, reason };
}

/**
 * A status read consults exactly the targets a fix would reserve. The
 * opposite action's marker is checked here, never for a peer action.
 */
export function sourceGuard(
  { claims }: MediaContext,
  owner: string,
  mode: "check" | "reserve",
  onRefusal: (error: MediaError | undefined) => void,
): ImportGuard["reserve"] {
  return (targets, shared, blockedBy) => {
    const allowed =
      (blockedBy === undefined || !claims.targetHeldByOther(owner, blockedBy)) &&
      (mode === "reserve"
        ? claims.tryClaimTargets(owner, targets, shared)
        : targets.every((target) => !claims.targetHeldByOther(owner, target, shared)));
    if (!allowed) {
      const conflict = sourceConflict(
        claims,
        blockedBy === undefined ? targets : [...targets, blockedBy],
        shared,
      );
      onRefusal(conflict);
    }
    return allowed;
  };
}

/**
 * Whether a claim whose outcome is unknown is released for want of evidence,
 * its hold bound having passed. Where acting on one entry acts on its whole
 * download it never is. Both actions need a direct reply and a complete
 * read of the queue or command list to resolve an uncertain outcome.
 */
function holdExpired(context: PendingContext, claimed: PendingDownload): boolean {
  const application = claimed.application;
  const whole =
    isMediaApplication(application) && profileFor(application).downloadScope.kind === "download";
  return !whole && context.clock.now() - claimed.attemptedAt >= uncertainHoldMs;
}

/** One read of the whole queue, shared by every check that asks for it. */
export type QueueSnapshotRead = (activity: MediaProfile) => Promise<QueueSnapshot>;

/**
 * Whether a download is shown gone from its application's queue. Where acting
 * on one entry acts on the whole download, that takes a read of the whole
 * queue shown complete — the download may have been refiled under another
 * title meanwhile, where the title's own rows would not show it; elsewhere,
 * the title's own rows, read in full. A read that cannot show the whole of
 * what it covers shows nothing gone. In the whole queue, the entry the action
 * was sent for counts as the download as well as the download's own
 * identifier does. In either read, a row that belongs to a download but does
 * not say which may be this one, so nothing is shown gone beside it.
 */
async function downloadGone(
  adapter: ApplicationAdapter,
  activity: MediaProfile,
  claimed: PendingDownload,
  key: string,
  snapshot: QueueSnapshotRead,
): Promise<boolean> {
  if (activity.downloadScope.kind === "download") {
    const whole = await snapshot(activity);
    return (
      whole.status === "complete" &&
      !whole.rows.some(
        (row) =>
          row.queueItemId === claimed.queueItemId ||
          namesNoDownload(row.state()) ||
          keyOf(activity.application, row.downloadIdentity, row.queueItemId).key === key,
      )
    );
  }
  if (claimed.mediaId === undefined) return false;
  const rows = await readQueueForMedia(adapter.client, claimed.mediaId, activity, "summary");
  return (
    !rows.truncated &&
    !rows.items.some(namesNoDownload) &&
    !groupDownloads(rows.items).some((download) => download.key === key)
  );
}

/** The command states after which an import will not move again. */
const endedCommandStates = new Set([
  "completed",
  "failed",
  "aborted",
  "cancelled",
  "canceled",
  "orphaned",
]);

// A missing album command may never return. Retry at most once a minute
// on demand. A weak key ties the deadline to this exact pending outcome,
// so releasing a claim drops its state and a new import never inherits it.
const missingCommandRetryMs = 60_000;
const retryMissingCommandAt = new WeakMap<PendingOutcome, number>();

/** How many imports one refresh reads back at a time. */
const refreshConcurrency = 4;

/**
 * How long a file import or single-entry replacement whose answer was lost is held with no
 * evidence either way, from its `attemptedAt`. Long enough for a queued import to run on an
 * instance working through its backlog; short enough that a lost answer
 * cannot hold a download, and a place in the bounded map, for the life of
 * the process.
 */
export const uncertainHoldMs = 30 * 60 * 1000;

/**
 * How long to wait before reading the command list for a lost import.
 * Measured from `attemptedAt` for files and from a direct reply for albums.
 */
export const uncertainCommandWindowMs = 2 * 60 * 1000;

/**
 * Whether the library's records show a file for every unit an import is for,
 * read through the same kind that started the import.
 */
async function everyTargetHasFile(
  adapter: ApplicationAdapter,
  claimed: PendingDownload,
): Promise<boolean> {
  if (claimed.mediaId === undefined) return false;
  const units = kindProfiles[claimed.kind].units;
  const targets = units.ofImport(claimed.mediaId, claimed.unitIds);
  const files = await units.fileStates(adapter.client, claimed.mediaId, targets);
  return targets.length > 0 && targets.every((id) => files.get(id) === true);
}

/**
 * Whether there is evidence that a file import whose answer was lost is over, or
 * never arrived: its download has left the queue, the library has a file for
 * everything it was for, or — once the request has had time to arrive — the
 * instance lists no command that is, or may be, an unfinished import. Past the
 * hold bound it is released for want of evidence. A read that fails is no
 * evidence, and nor is an absence from a read that stopped at its bound.
 */
async function uncertainImportSettled(
  context: PendingContext,
  adapter: ApplicationAdapter,
  key: string,
  claimed: PendingDownload,
  snapshot: QueueSnapshotRead,
): Promise<boolean> {
  const age = context.clock.now() - claimed.attemptedAt;
  if (holdExpired(context, claimed)) {
    return true;
  }
  const application = claimed.application;
  if (!isMediaApplication(application)) {
    return false;
  }
  try {
    // Absence counts only from a read that covered the whole answer: a read
    // the scan bound cut short says nothing about the rows beyond it.
    if (await downloadGone(adapter, profileFor(application), claimed, key, snapshot)) {
      return true;
    }
    if (await everyTargetHasFile(adapter, claimed)) {
      return true;
    }
    if (age < uncertainCommandWindowMs) {
      return false;
    }
    return await noUnfinishedCommand(adapter.client, manualImportCommandName, endedCommandStates);
  } catch {
    return false;
  }
}

/**
 * A whole-download replacement can still delete files after a queue entry
 * disappears. Only a direct reply lets us rely on a complete queue read.
 * Single-entry replacements retain their time bound.
 */
async function uncertainReplacementSettled(
  context: PendingContext,
  adapter: ApplicationAdapter,
  key: string,
  claimed: PendingDownload,
  snapshot: QueueSnapshotRead,
): Promise<boolean> {
  if (holdExpired(context, claimed)) {
    return true;
  }
  const application = claimed.application;
  if (!isMediaApplication(application) || isUnansweredReplacement(claimed)) {
    return false;
  }
  try {
    return await downloadGone(adapter, profileFor(application), claimed, key, snapshot);
  } catch {
    return false;
  }
}

/**
 * Whether one claim can be released: there are signs that what it waits on is
 * over or never happened, or its hold bound has passed. Any other doubt keeps it.
 */
async function pendingSettled(
  context: PendingContext,
  adapter: ApplicationAdapter,
  key: string,
  claimed: PendingOutcome,
  snapshot: QueueSnapshotRead,
  albumSettled: (claimed: PendingDownload) => Promise<boolean>,
): Promise<boolean> {
  // A different PUT can supply matching monitoring state. Moved files
  // can look deleted. Neither read proves an unanswered removal finished.
  if (claimed.action === "remove") return false;
  if (claimed.action === "replace") {
    return uncertainReplacementSettled(context, adapter, key, claimed, snapshot);
  }
  const { application } = claimed;
  const byAlbum =
    isMediaApplication(application) && mediaApplicationProfiles[application].importUnit === "album";
  if (claimed.commandId === undefined) {
    return byAlbum
      ? albumSettled(claimed)
      : uncertainImportSettled(context, adapter, key, claimed, snapshot);
  }
  try {
    const retryAt = retryMissingCommandAt.get(claimed);
    if (retryAt !== undefined) {
      const now = context.clock.elapsedMs();
      if (now < retryAt) return false;
      // Reserve the retry before yielding so concurrent calls share the cooldown.
      retryMissingCommandAt.set(claimed, now + missingCommandRetryMs);
    }
    const refresh = await readCommandRecord(
      adapter.client,
      application,
      claimed.commandId,
      byAlbum ? manualImportCommandName : undefined,
    );
    if (refresh.status !== "observed") return false;
    const { state, warnings } = refresh.observation;
    if (state === undefined && warnings?.includes(commandGoneWarning)) {
      // File imports treat a 404 as an aged-out command. An album stays reserved.
      if (!byAlbum) return true;
      retryMissingCommandAt.set(claimed, context.clock.elapsedMs() + missingCommandRetryMs);
      return false;
    }
    retryMissingCommandAt.delete(claimed);
    return state !== undefined && endedCommandStates.has(state.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Reads pending work for one instance, optionally only conflicting claims,
 * and releases each claim whose import has ended or whose file import
 * command has expired. Without a matching terminal record, a known album
 * import may hold its claim for the life of this process. An import or a
 * replacement whose answer was lost has its own checks above.
 *
 * It walks the claims themselves rather than the queue, because a finished
 * import's download normally leaves the queue, and a claim found only through
 * the queue would then never be released — the map would fill and refuse every
 * fix. Anything else — still queued or running, a state nobody recognizes, or a
 * read that failed — keeps its claim, because releasing one is what would let a
 * second import start; the map's bound, and the hold bound on a file import or
 * single-entry replacement whose answer was lost, cap what doubt can hold. Both `media_status` and
 * `media_fix` run it before they judge anything, so within a call whether a
 * download is waited on is {@link pendingAction}.
 */
export async function refreshPending(
  context: PendingContext,
  adapter: ApplicationAdapter,
  readSnapshot: QueueSnapshotRead = (activity) => readQueueSnapshot(adapter.client, activity),
  target?: string | readonly string[],
  shared?: readonly string[],
): Promise<void> {
  const pending = context.claims.pending(target, shared).filter(([, claimed]) => {
    if (claimed.application !== adapter.application || context.checked?.has(claimed)) return false;
    context.checked?.add(claimed);
    return true;
  });
  // Every claim here is one application's, so one read of its whole queue,
  // taken when first asked for, answers every absence check of this refresh.
  let whole: Promise<QueueSnapshot> | undefined;
  const snapshot: QueueSnapshotRead = (activity) => {
    whole ??= readSnapshot(activity);
    return whole;
  };
  // Queue rows can vanish and files appear mid-import. Share a command list
  // only across albums whose reply window had passed before this read began.
  const cutoff = context.clock.elapsedMs() - uncertainCommandWindowMs;
  let ended: Promise<boolean> | undefined;
  const albumSettled = async (claimed: PendingDownload) => {
    if (claimed.albumReplyAt === undefined || claimed.albumReplyAt > cutoff) return false;
    ended ??= allCommandsEnded(adapter.client, adapter.application, endedCommandStates).catch(
      () => false,
    );
    return ended;
  };
  for (let index = 0; index < pending.length; index += refreshConcurrency) {
    await Promise.all(
      pending.slice(index, index + refreshConcurrency).map(async ([key, claimed]) => {
        if (await pendingSettled(context, adapter, key, claimed, snapshot, albumSettled)) {
          context.claims.releasePending(key, claimed);
        }
      }),
    );
  }
}

/**
 * What this process is still waiting on for a download, as last refreshed:
 * an unfinished import, a replacement whose answer was lost, or nothing.
 */
export function pendingAction(
  context: MediaContext,
  download: Download,
): PendingAction | undefined {
  const { claims } = context;
  let pending =
    claims.pendingOf(download.key)?.action ?? claims.pendingForTarget(download.key)?.action;
  // An entry held with its download can lose its identity or join another
  // group. Check every row by application and entry, just as when reserving
  // it. A pending import takes precedence over a lost replacement answer.
  for (const row of download.rows) {
    const action = claims.pendingForTarget(queueEntryKey(row))?.action;
    if (action === "import") {
      return action;
    }
    pending ??= action;
  }
  return pending === "remove" ? undefined : pending;
}

/** Warned when a download's parts could not all be named. */
export const unnamedEpisodesWarning =
  "the episodes of a download could not all be named, so it carries no episodes label";

/**
 * The label a download of this kind carries, or `undefined` for a kind that
 * labels none, and with a warning where any of its rows names a unit the parts
 * do not cover.
 */
export function downloadLabel(
  kind: TitleKind,
  download: Download,
  parts: UnitParts | undefined,
  warnings: string[],
): string | undefined {
  const { label, units } = kindProfiles[kind];
  if (label === undefined) {
    return undefined;
  }
  const named: NumberedPart[] = [];
  for (const row of download.rows) {
    const id = units.ofRow(row);
    const found = id === undefined ? undefined : parts?.get(id);
    if (found === undefined) {
      if (!warnings.includes(unnamedEpisodesWarning)) {
        warnings.push(unnamedEpisodesWarning);
      }
      return undefined;
    }
    named.push(found);
  }
  return label.render(named);
}

/** A whole percentage of a download's bytes that have arrived, where the sizes say. */
function progressOf(row: QueueItem | undefined): number | undefined {
  const size = row?.progress?.sizeBytes;
  const remaining = row?.progress?.remainingBytes;
  if (size === undefined || remaining === undefined || size <= 0 || remaining < 0) {
    return undefined;
  }
  return Math.min(100, Math.max(0, Math.floor(((size - remaining) / size) * 100)));
}

function resolutionOfDownload(download: Download): Resolution | undefined {
  return resolutionOf(download.rows[0]?.resolution);
}

/** One download as `media_status` reports it. */
export function reportDownload<TKind extends TitleKind, TId extends TitleId>(
  title: { readonly kind: TKind; readonly id: TId; readonly title?: string | undefined },
  download: Download,
  judgement: Judgement,
  episodes: string | undefined,
): Omit<ReportedDownload, "kind" | "id"> & { readonly kind: TKind; readonly id: TId } {
  const resolution = resolutionOfDownload(download);
  const progress = judgement.state === "downloading" ? progressOf(download.rows[0]) : undefined;
  return {
    kind: title.kind,
    id: title.id,
    ...(title.title === undefined ? {} : { title: title.title }),
    ...(episodes === undefined ? {} : { episodes }),
    state: judgement.state,
    ...(resolution === undefined ? {} : { resolution }),
    ...(progress === undefined ? {} : { progress }),
    ...(judgement.state === "stuck" ? { reason: judgement.reason, remedy: judgement.remedy } : {}),
  };
}
