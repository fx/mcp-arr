import { z } from "zod";
import type { UpstreamClient, UpstreamQuery } from "../../http/client.js";
import { isUpstreamError, UpstreamError } from "../../http/errors.js";
import { type ConfiguredKeyCheck, withheldMarker } from "../../http/secrets.js";
import type { MediaApplication, MediaRef } from "../library/model.js";
import { mediaRef } from "../library/model.js";
import {
  type AdapterPage,
  defaultScanLimit,
  type PageWindow,
  pageNumberFor,
  projectPage,
} from "../library/paging.js";
import {
  count,
  flag,
  languageList,
  languageNames,
  optionalUpstreamId,
  pagedEnvelope,
  present,
  upstreamId,
  upstreamNumber,
  upstreamText,
} from "../library/parse.js";
import type { DetailLevel } from "../library/requests.js";
import {
  episodesOf,
  levelOf,
  type MediaActivityProfile,
  type MediaChildProfile,
  mediaApplicationProfiles,
  protocolOf,
} from "../media-application.js";
import { UnservedOperationError } from "../unserved.js";
import type {
  BlocklistRecord,
  DiskCondition,
  HistoryRecord,
  QueueItem,
  QueueStatusMessage,
  QueueSummary,
} from "./model.js";
import {
  queueItemKindForStatus,
  queueStatuses,
  trackedDownloadStates,
  trackedDownloadStatuses,
} from "./model.js";
import {
  closedWord,
  downloadIdentity,
  maxTitleLength,
  optionalClosedWord,
  parseActivity,
  qualityName,
  qualityResolution,
  qualitySchema,
  safeLabel,
  safeUpstreamLabel,
  safeUpstreamText,
  verbatimDownloadIdentity,
} from "./parse.js";
import { type ActivityRequestFor, withinWindow } from "./requests.js";
import {
  filteredUpstreamPage,
  type HistoryUpstream,
  historyEventType,
  mediaHistoryData,
  readHistory,
} from "./shared.js";

/**
 * The Sonarr and Radarr activity read adapters.
 *
 * The two applications answer these routes with the same payload shape and
 * differ only in which media record a row is associated with — a series and an
 * episode on Sonarr, a movie on Radarr — and in the names of the include flags
 * their queue endpoint accepts. So the schemas and the readers are written once
 * and the differences are supplied by a {@link MediaProfile}, rather than
 * duplicating every mapping twice with two field names changed.
 *
 * Every route here is a GET. No queue mutation, blocklist removal, or command
 * creation is reachable from this module: those are changes 0006 and 0010.
 */

export const mediaRoutes = {
  queue: "queue",
  queueStatus: "queue/status",
  queueDetails: "queue/details",
  blocklist: "blocklist",
  diskSpace: "diskspace",
} as const;

/**
 * How one application names the things the shared payloads have in common.
 *
 * A view of that application's {@link mediaApplicationProfiles} entry rather
 * than a second table: the field a row is filed under here is the same fact
 * the import and library adapters read, so it is stated once.
 */
export type MediaProfile = MediaActivityProfile;

export const sonarrProfile: MediaProfile = mediaApplicationProfiles.sonarr.activity;

export const radarrProfile: MediaProfile = mediaApplicationProfiles.radarr.activity;

export function profileFor(application: MediaApplication): MediaProfile {
  return mediaApplicationProfiles[application].activity;
}

const statusMessageSchema = z.object({
  title: upstreamText,
  messages: z.array(z.string()).nullish(),
});

const queueRecordSchema = z.object({
  id: upstreamId,
  title: upstreamText,
  status: upstreamText,
  trackedDownloadStatus: upstreamText,
  trackedDownloadState: upstreamText,
  statusMessages: z.array(statusMessageSchema).nullish(),
  errorMessage: upstreamText,
  size: upstreamNumber,
  sizeleft: upstreamNumber,
  timeleft: upstreamText,
  estimatedCompletionTime: upstreamText,
  added: upstreamText,
  protocol: upstreamText,
  indexer: upstreamText,
  downloadClient: upstreamText,
  downloadId: upstreamText,
  quality: qualitySchema,
  languages: languageList,
  seriesId: optionalUpstreamId,
  episodeId: optionalUpstreamId,
  movieId: optionalUpstreamId,
  artistId: optionalUpstreamId,
  albumId: optionalUpstreamId,
});

type QueueUpstream = z.infer<typeof queueRecordSchema>;

/**
 * What a whole-queue read establishes for every row: which row it is and which
 * download it belongs to, and nothing else, so a row the resolution does not act on cannot stop the read with a
 * malformed field. Only an application that acts on whole downloads — Lidarr,
 * whose rows name an artist and an album — reads its queue this way.
 */
const queueIdentitySchema = queueRecordSchema.pick({ id: true, downloadId: true });

/** Text whose malformed value reads as a word nobody named, never as absent. */
const lenientText = upstreamText.catch("unknown");

/** A row's state and whether it names a download, each field read on its own. */
const queueStateSchema = z.object({
  id: upstreamId,
  status: lenientText,
  trackedDownloadStatus: lenientText,
  trackedDownloadState: lenientText,
  downloadId: lenientText,
});

/** The record and album a row is filed under, read only for a row acted on. */
const queueAssociationSchema = queueRecordSchema.pick({ artistId: true, albumId: true });

/** What a row the resolution acts on is also read for: its associations and its state. */
const queueRowSchema = queueIdentitySchema.extend({
  ...queueAssociationSchema.shape,
  ...queueRecordSchema.pick({
    status: true,
    trackedDownloadStatus: true,
    trackedDownloadState: true,
  }).shape,
});

/** The queue entry an unattended scan must still find before following it. */
export interface JudgedDownload {
  readonly row: QueueItem;
  readonly verbatimIdentity: string;
  /** The caller's import-state rule, applied to fresh rows that may be for this album. */
  readonly mayBeImporting: (item: QueueItem) => boolean;
}

/** Unknown states cannot establish that the state stayed the same. */
export function sameQueueState(row: QueueItem, current: QueueItem): boolean {
  const judged = row.evidence;
  const now = current.evidence;
  const compared = [
    [judged.status, now.status],
    [judged.trackedState, now.trackedState],
    [judged.trackedStatus, now.trackedStatus],
  ] as const;
  return compared.every(([was, is]) => was === is && was !== "unknown");
}

/** The record a row names in one field, or `undefined` where it names none that can be read. */
function namedId(record: unknown, field: "albumId" | "artistId" | "seriesId" | "movieId") {
  const fields = z.record(z.string(), z.unknown()).safeParse(record);
  const id = optionalUpstreamId.safeParse(fields.data?.[field]).data;
  return typeof id === "number" && id > 0 ? id : undefined;
}

/**
 * Whether a row is, or may be, importing into the album being imported.
 *
 * Lidarr 3.1.6.5079's `QueueService.MapQueue` lists a download it matched to
 * no album with no album id, and `CompletedDownloadService.Import` imports it
 * all the same, into the artist it names. So such a row competes too, unless
 * it names another artist. An album's own row competes by its state, and a
 * state that cannot be read may be an import.
 */
export function competingAlbumImport(
  profile: MediaProfile,
  record: unknown,
  expected: JudgedDownload,
  withhold: ConfiguredKeyCheck,
): boolean {
  const album = namedId(record, "albumId");
  if (album === undefined) {
    const parent = namedId(record, profile.record.field);
    if (parent !== undefined && parent !== expected.row.context.mediaId) {
      return false;
    }
  } else if (String(album) !== expected.row.album?.id) {
    return false;
  }
  return expected.mayBeImporting(queueRowState(profile, record, withhold));
}

/**
 * A row's state alone, for a decision nothing else on the row changes. The
 * digest of a malformed download identifier says only that there is one.
 */
function queueRowState(
  profile: MediaProfile,
  record: unknown,
  withhold: ConfiguredKeyCheck,
): QueueItem {
  const state = parseActivity(queueStateSchema, record, profile.application, mediaRoutes.queue);
  return mapQueueItem(profile, state, "summary", withhold);
}

/** Checks a scan's raw queue entry against the one its remedy was decided from. */
export function matchesJudgedDownload(
  profile: MediaProfile,
  record: unknown,
  { row, verbatimIdentity }: JudgedDownload,
  withhold: ConfiguredKeyCheck,
): boolean {
  const parsed = queueRowSchema.safeParse(record);
  if (!parsed.success || verbatimOf(parsed.data.downloadId) !== verbatimIdentity) {
    return false;
  }
  const current = mapQueueItem(profile, parsed.data, "summary", withhold);
  return (
    current.context.queueItemId === row.context.queueItemId &&
    current.context.mediaId === row.context.mediaId &&
    current.album?.id === row.album?.id &&
    sameQueueState(row, current)
  );
}

const queueStatusSchema = z.object({
  totalCount: z.number().int(),
  count: z.number().int(),
  unknownCount: z.number().int(),
  errors: z.boolean(),
  warnings: z.boolean(),
  unknownErrors: z.boolean(),
  unknownWarnings: z.boolean(),
});

/**
 * Exported because change 0010's removal mutation parses the same payload: it
 * re-reads one blocked release before it writes, and reading it through a
 * second declaration of the same shape is how the two would drift apart.
 */
export const blocklistRecordSchema = z.object({
  id: upstreamId,
  sourceTitle: upstreamText,
  date: upstreamText,
  protocol: upstreamText,
  indexer: upstreamText,
  message: upstreamText,
  quality: qualitySchema,
  seriesId: optionalUpstreamId,
  episodeIds: z.array(upstreamId).nullish(),
  movieId: optionalUpstreamId,
  artistId: optionalUpstreamId,
  albumIds: z.array(upstreamId).nullish(),
});

const diskSpaceSchema = z.object({
  path: upstreamText,
  label: upstreamText,
  freeSpace: upstreamNumber,
  totalSpace: upstreamNumber,
});

/** The upstream identifier of the series or movie a row is associated with. */
function mediaIdOf(
  profile: MediaProfile,
  record: {
    readonly seriesId?: number | null | undefined;
    readonly movieId?: number | null | undefined;
    readonly artistId?: number | null | undefined;
  },
): number | undefined {
  const id = count(record[profile.record.field]);
  // Upstream reports zero for a row it could not associate with anything — an
  // unknown download-client item — and zero is not an identifier.
  return id === undefined || id <= 0 ? undefined : id;
}

function mediaAssociation(profile: MediaProfile, id: number | undefined): MediaRef | undefined {
  if (id === undefined) {
    return undefined;
  }
  return mediaRef(profile.application, profile.record.kind, id);
}

/**
 * The record of one level beneath the top-level one that a row names, where
 * the application has that level.
 */
function levelAssociation(
  level: MediaChildProfile | undefined,
  application: MediaApplication,
  value: number | null | undefined,
): MediaRef | undefined {
  const id = count(value);
  if (level === undefined || id === undefined || id <= 0) {
    return undefined;
  }
  return mediaRef(application, level.kind, id);
}

function episodeAssociation(
  profile: MediaProfile,
  value: number | null | undefined,
): MediaRef | undefined {
  return levelAssociation(episodesOf(profile), profile.application, value);
}

function albumAssociation(
  profile: MediaProfile,
  value: number | null | undefined,
): MediaRef | undefined {
  return levelAssociation(levelOf(profile, "album"), profile.application, value);
}

/** One member, only where it has a value. */
function defined<TKey extends string, TValue>(
  key: TKey,
  value: TValue | undefined,
): { [K in TKey]?: TValue } {
  return (value === undefined ? {} : { [key]: value }) as { [K in TKey]?: TValue };
}

/**
 * The download protocol a row names, in the server's words.
 *
 * Where the application writes the normalized words itself, the word is passed
 * through the sanitizer as every other label is. Where it writes words of its
 * own, the profile maps them, and any other word — a plug-in's protocol — is
 * `unknown`: never refused, guessed at, or echoed.
 */
export function protocolWord(
  profile: MediaProfile,
  value: string | null | undefined,
): string | undefined {
  return protocolOf(profile.protocols, safeLabel(value));
}

/**
 * Every episode a record names, for the payloads that name more than one.
 *
 * A blocklist record for a season pack lists each episode it covered, and
 * keeping only the first would understate what re-allowing the release brings
 * back — so the whole list is mapped, and an empty one is absent rather than
 * reported as a record that names no episode at all.
 */
function levelAssociations(
  associate: (value: number) => MediaRef | undefined,
  values: readonly number[] | null | undefined,
): readonly MediaRef[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const refs = values.map(associate).filter((ref): ref is MediaRef => ref !== undefined);
  return refs.length === 0 ? undefined : refs;
}

/**
 * How many status-message groups and messages one row may carry.
 *
 * Status messages are the richest evidence a blocked import produces and also
 * the part of the payload an unfriendly release name reaches verbatim, so the
 * count is bounded as well as the content: a row cannot turn one queue page
 * into an unbounded payload by carrying hundreds of them.
 */
const maxStatusMessageGroups = 20;
const maxStatusMessages = 20;

/**
 * The language names upstream reported, through the sanitizer like every other
 * upstream string.
 *
 * These are conventional words in practice, but "in practice" is not the rule:
 * every piece of text this module publishes comes from an instance this server
 * does not control, and one exception is how a sanitizer stops being a
 * guarantee and becomes a habit.
 */
function safeLanguages(languages: z.infer<typeof languageList>): readonly string[] | undefined {
  const names = languageNames(languages);
  if (names === undefined) {
    return undefined;
  }
  const cleaned = names
    .map((name) => safeLabel(name))
    .filter((name): name is string => name !== undefined);
  return cleaned.length === 0 ? undefined : cleaned;
}

function statusMessages(
  groups: z.infer<typeof statusMessageSchema>[] | null | undefined,
  withhold: ConfiguredKeyCheck,
): readonly QueueStatusMessage[] {
  if (!Array.isArray(groups)) {
    return [];
  }
  return groups.slice(0, maxStatusMessageGroups).map((group) => ({
    title: safeUpstreamText(group.title, withhold, maxTitleLength),
    messages: (group.messages ?? [])
      .slice(0, maxStatusMessages)
      .map((message) => safeUpstreamText(message, withhold))
      .filter((message): message is string => message !== undefined),
  }));
}

export function mapQueueItem(
  profile: MediaProfile,
  record: QueueUpstream,
  detail: DetailLevel,
  withhold: ConfiguredKeyCheck,
): QueueItem {
  const application = profile.application;
  const status = closedWord(record.status, queueStatuses, "unknown");
  const kind = queueItemKindForStatus(status);
  const mediaId = mediaIdOf(profile, record);
  return {
    application,
    kind,
    context: { application, kind, queueItemId: record.id, mediaId },
    title: safeUpstreamText(record.title, withhold, maxTitleLength) ?? `queue item ${record.id}`,
    media: mediaAssociation(profile, mediaId),
    episode: episodeAssociation(profile, record.episodeId),
    // Present only where the application names one, so a row from an
    // application with no albums carries no such member at all.
    ...defined("album", albumAssociation(profile, record.albumId)),
    quality: qualityName(record.quality),
    resolution: qualityResolution(record.quality),
    evidence: {
      status,
      trackedStatus: optionalClosedWord(
        record.trackedDownloadStatus,
        trackedDownloadStatuses,
        "unknown",
      ),
      trackedState: optionalClosedWord(
        record.trackedDownloadState,
        trackedDownloadStates,
        "unknown",
      ),
      statusMessages: statusMessages(record.statusMessages, withhold),
      errorMessage: safeUpstreamText(record.errorMessage, withhold),
    },
    progress: present({
      sizeBytes: count(record.size),
      remainingBytes: count(record.sizeleft),
      timeLeft: safeLabel(record.timeleft),
      estimatedCompletionTime: safeLabel(record.estimatedCompletionTime),
      added: safeLabel(record.added),
    }),
    // The download-client identifier itself is never mapped; what survives is
    // the salted digest of it, which is enough to recognize the same download
    // in a history record and nothing more.
    origin: present({
      protocol: protocolWord(profile, record.protocol),
      indexer: safeUpstreamLabel(record.indexer, withhold),
      downloadClient: safeUpstreamLabel(record.downloadClient, withhold),
      downloadIdentity: downloadIdentity(record.downloadId),
    }),
    languages: detail === "full" ? safeLanguages(record.languages) : undefined,
  };
}

/** The queue's own counters, which upstream answers in a single small object. */
export async function readQueueStatus(
  client: UpstreamClient,
  profile: MediaProfile,
): Promise<QueueSummary> {
  const body = await client.get(mediaRoutes.queueStatus);
  const status = parseActivity(
    queueStatusSchema,
    body,
    profile.application,
    mediaRoutes.queueStatus,
  );
  return { application: profile.application, ...status };
}

/**
 * One bounded page of the queue.
 *
 * The window is applied by the instance: `queue` is server-paged, and this
 * adapter asks for the page it wants rather than fetching the queue and
 * slicing it. Neither application filters the queue by media record, so a media
 * filter is applied to the records that page returned, and `hasMore` still
 * comes from the total the instance reported.
 */
export async function readQueue(
  client: UpstreamClient,
  window: PageWindow,
  request: ActivityRequestFor<"queue">,
  profile: MediaProfile,
): Promise<AdapterPage<QueueItem>> {
  const body = await client.get(mediaRoutes.queue, {
    ...profile.queueInclude,
    page: pageNumberFor(window),
    pageSize: window.pageSize,
    sortKey: "timeleft",
    sortDirection: "ascending",
  });
  const envelope = parseActivity(
    pagedEnvelope(queueRecordSchema),
    body,
    profile.application,
    mediaRoutes.queue,
  );
  const wanted = request.mediaIds === undefined ? undefined : new Set(request.mediaIds);
  const records = envelope.records.filter((record) => {
    const mediaId = mediaIdOf(profile, record);
    return wanted === undefined || (mediaId !== undefined && wanted.has(mediaId));
  });

  return filteredUpstreamPage(
    records.map((record) =>
      mapQueueItem(profile, record, request.detail, client.carriesConfiguredKey),
    ),
    window,
    envelope.records.length,
    count(envelope.totalRecords),
  );
}

/**
 * Reads `queue/details`, narrowed to one media record where `scope` names it.
 *
 * Without a scope the request names no record, so a 404 says that the route is
 * missing and not that a record is gone.
 */
export async function getQueueDetails(
  client: UpstreamClient,
  scope: { readonly parameter: string; readonly mediaId: number | undefined },
  query: UpstreamQuery = {},
): Promise<unknown> {
  if (scope.mediaId !== undefined) {
    return client.get(mediaRoutes.queueDetails, { ...query, [scope.parameter]: scope.mediaId });
  }
  try {
    return await client.get(mediaRoutes.queueDetails, query);
  } catch (error) {
    if (isUpstreamError(error) && error.kind === "not-found") {
      const { application, operation, status } = error;
      throw new UpstreamError("unexpected-response", { application, operation, status });
    }
    throw error;
  }
}

/**
 * Focused detail for one queue row.
 *
 * The read is scoped to the media record the queue reference retained, which is
 * what keeps it bounded: `queue/details` answers one series or movie rather
 * than the whole queue. A row that upstream never associated with a media
 * record has no such scope, and then the endpoint's unscoped answer is searched
 * under the projection's scan bound instead. Either way exactly one row can
 * come back, and a row that is no longer there is reported as absent so the
 * service can turn it into a stale reference.
 */
export async function readQueueDetails(
  client: UpstreamClient,
  request: ActivityRequestFor<"queue_details">,
  profile: MediaProfile,
): Promise<QueueItem | undefined> {
  if (request.mediaId === undefined && profile.unscopedDetail === "paged_queue") {
    return findOnQueuePage(client, request, profile);
  }
  const row = await readQueueRow(client, request, profile);
  return row.status === "found" ? row.item : undefined;
}

/** What looking for one row in a `queue/details` answer established. */
export type QueueRowLookup =
  | { readonly status: "found"; readonly item: QueueItem }
  | { readonly status: "absent" }
  | { readonly status: "incomplete" };

/**
 * One row of a `queue/details` answer, telling a row the answer does not hold
 * from one it cannot be shown not to hold: the projection's scan bound stopped
 * before the end, or a record's id is below 1 and so names no row.
 */
export async function readQueueRow(
  client: UpstreamClient,
  request: ActivityRequestFor<"queue_details">,
  profile: MediaProfile,
): Promise<QueueRowLookup> {
  const body = await getQueueDetails(
    client,
    { parameter: profile.detailParameter, mediaId: request.mediaId },
    profile.queueInclude,
  );
  const records = parseActivity(
    z.array(queueRecordSchema),
    body,
    profile.application,
    mediaRoutes.queueDetails,
  );
  const page = projectPage({
    source: records,
    window: { offset: 0, pageSize: 1 },
    include: (record) => record.id === request.queueItemId,
    map: (record) => mapQueueItem(profile, record, request.detail, client.carriesConfiguredKey),
  });
  const item = page.items[0];
  if (item !== undefined) {
    return { status: "found", item };
  }
  // The projection warns only where it stopped before the end of the answer.
  const complete = page.warnings === undefined && records.every((record) => record.id >= 1);
  return { status: complete ? "absent" : "incomplete" };
}

/**
 * A row that names no record, found on the paged queue.
 *
 * Lidarr answers an unscoped `queue/details` with the whole queue, so a row it
 * never associated with an artist is looked for on one page of the paged
 * `queue` instead, which carries rows of unknown artists and is bounded by the
 * projection's scan bound. A row beyond that page is reported absent, as a row
 * beyond the bound of an unscoped `queue/details` is.
 */
async function findOnQueuePage(
  client: UpstreamClient,
  request: ActivityRequestFor<"queue_details">,
  profile: MediaProfile,
): Promise<QueueItem | undefined> {
  const body = await client.get(mediaRoutes.queue, {
    ...profile.queueInclude,
    page: 1,
    pageSize: defaultScanLimit,
    sortKey: "timeleft",
    sortDirection: "ascending",
  });
  const envelope = parseActivity(
    pagedEnvelope(queueRecordSchema),
    body,
    profile.application,
    mediaRoutes.queue,
  );
  const record = envelope.records.find((candidate) => candidate.id === request.queueItemId);
  return record === undefined
    ? undefined
    : mapQueueItem(profile, record, request.detail, client.carriesConfiguredKey);
}

/**
 * What one read of the whole queue established.
 *
 * `incomplete` is its own answer rather than a smaller one: a read that cannot
 * show it holds every row — a queue longer than the scan bound, or an answer
 * whose total is missing or disagrees with the rows it carries — has not seen
 * every row of any download, and a row it does not hold is not shown absent.
 */
export type QueueSnapshot =
  | { readonly status: "complete"; readonly rows: readonly QueueSnapshotRow[] }
  | { readonly status: "incomplete" };

/** One row of a whole-queue read. */
export interface QueueSnapshotRow {
  readonly queueItemId: number;
  /** The salted digest of the download the row belongs to, where it names one. */
  readonly downloadIdentity?: string | undefined;
  /** The same digest of the identifier exactly as written, which tells two spellings apart. */
  readonly verbatimIdentity?: string | undefined;
  /**
   * The record the row is filed under, where it names one, read and checked
   * only now, for a row the resolution acts on: a malformed one refuses this
   * row, not the read.
   */
  readonly mediaId: () => number | undefined;
  /**
   * The row mapped whole, its state read and checked only now, for a row the
   * resolution acts on: a malformed state refuses this row, not the read.
   */
  readonly item: () => QueueItem;
  /** The row's state alone: a malformed field is unknown, and refuses nothing. */
  readonly state: () => QueueItem;
  /** Check a competing import without reading unrelated albums' states. */
  readonly competesWith: (expected: JudgedDownload) => boolean;
}

/**
 * The whole queue of an application that acts on whole downloads, read once.
 *
 * One download can carry rows for several albums and several artists — a
 * compilation, a split release — and the queue route offers no download
 * filter, so the whole queue is read, rows of unknown artists included. A
 * focused `queue/details` read is scoped to one artist and would miss the
 * rest, so it never establishes a download's extent; an unscoped one answers
 * unbounded, so it is never sent.
 *
 * The queue is read in one request, as one page the size of the scan bound.
 * Lidarr 3.1.6.5079's `QueueController.GetQueue` builds each answer — its rows
 * and its total — from one read of the queue it holds in memory, so one page
 * is one consistent queue. Pages read one after another are not: the queue is
 * re-read for each, and a row can move from a page not yet read onto one
 * already read. The read is complete only when its total is a count the page
 * could hold and the page holds exactly that many rows.
 */
export async function readQueueSnapshot(
  client: UpstreamClient,
  profile: MediaProfile,
  scanLimit = defaultScanLimit,
): Promise<QueueSnapshot & { summary(): MediaQueueRows }> {
  const scope = profile.downloadScope;
  const body = await client.get(mediaRoutes.queue, {
    ...(scope.kind === "download" ? scope.include : profile.queueInclude),
    page: 1,
    pageSize: scanLimit,
    sortKey: "timeleft",
    sortDirection: "ascending",
  });
  const envelope = parseActivity(
    pagedEnvelope(z.unknown()),
    body,
    profile.application,
    mediaRoutes.queue,
  );
  const total = count(envelope.totalRecords);
  const truncated =
    total === undefined ||
    !Number.isInteger(total) ||
    total < 0 ||
    total > scanLimit ||
    envelope.records.length !== total;
  const route = mediaRoutes.queue;
  // Only the overview needs progress and release details. Reading them
  // lazily keeps unrelated malformed fields out of mutation checks. Even
  // an incomplete page can be listed, but cannot prove a download whole.
  const summary = (): MediaQueueRows => {
    const records = parseActivity(
      z.array(queueRecordSchema),
      envelope.records.slice(0, scanLimit),
      profile.application,
      route,
    );
    return {
      items: records.map((record) =>
        mapQueueItem(profile, record, "summary", client.carriesConfiguredKey),
      ),
      verbatimIdentities: verbatimIdentitiesOf(records),
      truncated,
    };
  };
  if (truncated) return { status: "incomplete", summary };
  return {
    status: "complete",
    summary,
    rows: envelope.records.map((record): QueueSnapshotRow => {
      const identity = parseActivity(queueIdentitySchema, record, profile.application, route);
      return {
        queueItemId: identity.id,
        downloadIdentity: downloadIdentity(identity.downloadId),
        verbatimIdentity: verbatimOf(identity.downloadId),
        mediaId: () =>
          mediaIdOf(
            profile,
            parseActivity(queueAssociationSchema, record, profile.application, route),
          ),
        state: () => queueRowState(profile, record, client.carriesConfiguredKey),
        competesWith: (expected) =>
          competingAlbumImport(profile, record, expected, client.carriesConfiguredKey),
        item: () =>
          mapQueueItem(
            profile,
            parseActivity(queueRowSchema, record, profile.application, route),
            "summary",
            client.carriesConfiguredKey,
          ),
      };
    }),
  };
}

/** Every queue row filed under one series or movie, in the order upstream listed them. */
export interface MediaQueueRows {
  readonly items: readonly QueueItem[];
  /**
   * Each row's download identifier digested exactly as written, by queue item
   * id, where it names one and no other row of the title carries the same id:
   * what tells two spellings of one identifier apart. Read only where acting
   * on one row acts on its whole download.
   */
  readonly verbatimIdentities?: ReadonlyMap<number, string> | undefined;
  /**
   * Set when the scan bound stopped the read before the instance's answer
   * ended, or when the answer held a row that names no title.
   */
  readonly truncated: boolean;
}

/**
 * Every queue row of one series or movie.
 *
 * The same scoped `queue/details` request {@link readQueueDetails} sends, but
 * every returned row is mapped rather than only the one a queue item id names,
 * because a download the applications list once per episode — a season pack —
 * is several rows, and a caller asking about a title is asking about all of
 * them. The rows are matched to the media record here as well as by the
 * request's own scope, so an instance that answered unscoped still yields only
 * this title's rows. The traversal is bounded by the projection's scan bound,
 * and a read it cut short says so.
 */
export async function readQueueForMedia(
  client: UpstreamClient,
  mediaId: number,
  profile: MediaProfile,
  detail: DetailLevel,
): Promise<MediaQueueRows> {
  const body = await client.get(mediaRoutes.queueDetails, {
    ...profile.queueInclude,
    [profile.detailParameter]: mediaId,
  });
  const records = parseActivity(
    z.array(queueRecordSchema),
    body,
    profile.application,
    mediaRoutes.queueDetails,
  );
  const page = projectPage({
    source: records,
    window: { offset: 0, pageSize: defaultScanLimit },
    include: (record) => mediaIdOf(profile, record) === mediaId,
    map: (record) => mapQueueItem(profile, record, detail, client.carriesConfiguredKey),
  });
  // A row that names no title may be one of this title's — a season pack's
  // sibling, say — so the read is incomplete rather than merely smaller.
  const unowned = records.some((record) => mediaIdOf(profile, record) === undefined);
  return {
    items: page.items,
    truncated: unowned || page.hasMore || (page.warnings?.length ?? 0) > 0,
    // Read only where acting on one row acts on its whole download, the one
    // place a download is told from another spelled differently.
    ...(profile.downloadScope.kind === "download"
      ? {
          verbatimIdentities: verbatimIdentitiesOf(
            records.filter((record) => mediaIdOf(profile, record) === mediaId),
          ),
        }
      : {}),
  };
}

/**
 * Each row's download identifier digested exactly as written, by queue item
 * id, kept only for an id the rows carry once: under a repeated id, which
 * row's identifier a digest belongs to is not established. One pass counts
 * the ids and one more keeps the digests.
 */
export function verbatimIdentitiesOf(
  rows: readonly { readonly id: number; readonly downloadId?: string | null | undefined }[],
): ReadonlyMap<number, string> {
  const seen = new Map<number, number>();
  for (const row of rows) {
    seen.set(row.id, (seen.get(row.id) ?? 0) + 1);
  }
  const digests = new Map<number, string>();
  for (const row of rows) {
    const id = row.id;
    const digest = seen.get(id) === 1 ? verbatimOf(row.downloadId) : undefined;
    if (digest !== undefined) {
      digests.set(id, digest);
    }
  }
  return digests;
}

/** A download identifier's digest exactly as written, where it is one. */
function verbatimOf(value: string | null | undefined): string | undefined {
  return typeof value === "string" && downloadIdentity(value) !== undefined
    ? verbatimDownloadIdentity(value)
    : undefined;
}

export type BlocklistUpstream = z.infer<typeof blocklistRecordSchema>;

/**
 * Maps one blocked release.
 *
 * It is separate from the page that reads it because change 0010's removal
 * mutation re-reads exactly one such record before it writes, and the record a
 * plan discloses has to be mapped by the same function the query mapped it
 * with — otherwise a caller could be shown one record and have another removed.
 */
export function mapBlocklistRecord(
  profile: MediaProfile,
  record: BlocklistUpstream,
  withhold: ConfiguredKeyCheck,
): BlocklistRecord {
  const application = profile.application;
  const mediaId = mediaIdOf(profile, record);
  return {
    application,
    context: { application, blocklistRecordId: record.id },
    title: safeUpstreamText(record.sourceTitle, withhold, maxTitleLength),
    date: safeLabel(record.date),
    media: mediaAssociation(profile, mediaId),
    episodes: levelAssociations((value) => episodeAssociation(profile, value), record.episodeIds),
    ...defined(
      "albums",
      levelAssociations((value) => albumAssociation(profile, value), record.albumIds),
    ),
    quality: qualityName(record.quality),
    protocol: protocolWord(profile, record.protocol),
    indexer: safeUpstreamLabel(record.indexer, withhold),
    message: safeUpstreamText(record.message, withhold),
  };
}

/**
 * One bounded page of the blocklist.
 *
 * `blocklist` is server-paged and accepts no media or date filter, so both are
 * applied to the page the instance returned. Nothing here removes a record:
 * re-allowing a blocked release is a typed mutation owned by change 0010.
 */
export async function readBlocklist(
  client: UpstreamClient,
  window: PageWindow,
  request: ActivityRequestFor<"blocklist">,
  profile: MediaProfile,
): Promise<AdapterPage<BlocklistRecord>> {
  if (request.mediaIds !== undefined && !profile.blocklistMediaFilter) {
    // Emulating the filter would mean reading the whole blocklist.
    throw new UnservedOperationError(profile.application, "filtering the blocklist by media");
  }
  const body = await client.get(mediaRoutes.blocklist, {
    page: pageNumberFor(window),
    pageSize: window.pageSize,
    sortKey: "date",
    sortDirection: "descending",
  });
  const envelope = parseActivity(
    pagedEnvelope(blocklistRecordSchema),
    body,
    profile.application,
    mediaRoutes.blocklist,
  );
  const wanted = request.mediaIds === undefined ? undefined : new Set(request.mediaIds);

  const records = envelope.records.filter((record) => {
    const mediaId = mediaIdOf(profile, record);
    return (
      (wanted === undefined || (mediaId !== undefined && wanted.has(mediaId))) &&
      withinWindow(safeLabel(record.date), request)
    );
  });

  return filteredUpstreamPage(
    records.map((record) => mapBlocklistRecord(profile, record, client.carriesConfiguredKey)),
    window,
    envelope.records.length,
    count(envelope.totalRecords),
  );
}

/**
 * A volume's label, or its path's last segment where it has none — withheld
 * where either the label or the whole path quotes a configured API key, before
 * either is chosen: a key in the path could otherwise end in the segment, and
 * a withheld label falls back to nothing.
 */
function volumeLabel(
  volume: { readonly label?: string | null | undefined; readonly path?: string | null | undefined },
  withhold: ConfiguredKeyCheck,
): string | undefined {
  if ([volume.label, volume.path].some((value) => typeof value === "string" && withhold(value))) {
    return withheldMarker(withhold);
  }
  return safeLabel(volume.label) ?? safeLabel(volume.path?.split(/[\\/]/u).at(-1));
}

/**
 * Free space per volume.
 *
 * The mount's canonical path is not mapped. The upstream label names the volume
 * well enough to act on, and where an instance reports no label the path's last
 * segment stands in — a name, not a location on the operator's disk.
 */
export async function readDiskSpace(
  client: UpstreamClient,
  window: PageWindow,
  profile: MediaProfile,
): Promise<AdapterPage<DiskCondition>> {
  const body = await client.get(mediaRoutes.diskSpace);
  const volumes = parseActivity(
    z.array(diskSpaceSchema),
    body,
    profile.application,
    mediaRoutes.diskSpace,
  );
  return projectPage({
    source: volumes,
    window,
    map: (volume): DiskCondition => ({
      application: profile.application,
      label: volumeLabel(volume, client.carriesConfiguredKey),
      freeBytes: count(volume.freeSpace),
      totalBytes: count(volume.totalSpace),
    }),
  });
}

/**
 * One bounded page of history for a media application.
 *
 * A request naming exactly one media record is answered by that record's own
 * history route, which is the bounded way to ask the question; anything else
 * falls through to the shared routing.
 */
export function mapMediaHistoryRecord(
  profile: MediaProfile,
  record: HistoryUpstream,
  detail: DetailLevel,
  withhold: ConfiguredKeyCheck,
): HistoryRecord {
  const application = profile.application;
  const mediaId = mediaIdOf(profile, record);
  return {
    application,
    // The media association is retained in the context as well as reported as
    // a reference, because those two serve different readers: the reference
    // names the record for a caller, and the context is what a later
    // mark-failed re-reads it through.
    context: { application, historyRecordId: record.id, mediaId },
    eventType: historyEventType(record.eventType),
    date: safeLabel(record.date),
    title: safeUpstreamText(record.sourceTitle, withhold, maxTitleLength),
    media: mediaAssociation(profile, mediaId),
    episode: episodeAssociation(profile, record.episodeId),
    ...defined("album", albumAssociation(profile, record.albumId)),
    ...defined("track", levelAssociation(levelOf(profile, "track"), application, record.trackId)),
    quality: qualityName(record.quality),
    downloadIdentity: downloadIdentity(record.downloadId),
    successful: flag(record.successful),
    data: detail === "full" ? historyData(profile, record.data, withhold) : undefined,
  };
}

/** A history record's allowlisted data, with its protocol in the server's words. */
function historyData(
  profile: MediaProfile,
  bag: HistoryUpstream["data"],
  withhold: ConfiguredKeyCheck,
) {
  const data = mediaHistoryData(bag, withhold);
  return data === undefined || data.protocol === undefined
    ? data
    : { ...data, protocol: protocolWord(profile, data.protocol) };
}

export async function readMediaHistory(
  client: UpstreamClient,
  window: PageWindow,
  request: ActivityRequestFor<"history">,
  profile: MediaProfile,
): Promise<AdapterPage<HistoryRecord>> {
  const application = profile.application;
  const wanted = request.mediaIds === undefined ? undefined : new Set(request.mediaIds);

  const map = (record: HistoryUpstream): HistoryRecord =>
    mapMediaHistoryRecord(profile, record, request.detail, client.carriesConfiguredKey);

  const history = profile.history;
  if (history.paged) {
    // Every record the query names goes in one request to the paged route, or
    // the one album it names; never a route of its own, and never
    // `history/since`, both of which answer unpaged.
    return readHistory(client, window, request, {
      application,
      filter:
        request.albumId !== undefined
          ? { [history.childParameter]: request.albumId }
          : request.mediaIds === undefined
            ? undefined
            : { [history.parameter]: [...request.mediaIds] },
      since: false,
      include:
        wanted === undefined
          ? undefined
          : (record) => {
              const mediaId = mediaIdOf(profile, record);
              return mediaId !== undefined && wanted.has(mediaId);
            },
      map,
    });
  }

  const only = request.mediaIds?.length === 1 ? request.mediaIds[0] : undefined;
  return readHistory(client, window, request, {
    application,
    scoped:
      only === undefined
        ? undefined
        : {
            route: history.route,
            query: { [history.parameter]: only },
          },
    include:
      wanted === undefined
        ? undefined
        : (record) => {
            const mediaId = mediaIdOf(profile, record);
            return mediaId !== undefined && wanted.has(mediaId);
          },
    map,
  });
}
