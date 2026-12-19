import { z } from "zod";
import type { UpstreamClient } from "../../http/client.js";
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
  safeText,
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
): readonly QueueStatusMessage[] {
  if (!Array.isArray(groups)) {
    return [];
  }
  return groups.slice(0, maxStatusMessageGroups).map((group) => ({
    title: safeText(group.title, maxTitleLength),
    messages: (group.messages ?? [])
      .slice(0, maxStatusMessages)
      .map((message) => safeText(message))
      .filter((message): message is string => message !== undefined),
  }));
}

export function mapQueueItem(
  profile: MediaProfile,
  record: QueueUpstream,
  detail: DetailLevel,
): QueueItem {
  const application = profile.application;
  const status = closedWord(record.status, queueStatuses, "unknown");
  const kind = queueItemKindForStatus(status);
  const mediaId = mediaIdOf(profile, record);
  return {
    application,
    kind,
    context: { application, kind, queueItemId: record.id, mediaId },
    title: safeText(record.title, maxTitleLength) ?? `queue item ${record.id}`,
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
      statusMessages: statusMessages(record.statusMessages),
      errorMessage: safeText(record.errorMessage),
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
      indexer: safeLabel(record.indexer),
      downloadClient: safeLabel(record.downloadClient),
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
    records.map((record) => mapQueueItem(profile, record, request.detail)),
    window,
    envelope.records.length,
    count(envelope.totalRecords),
  );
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
  const body = await client.get(mediaRoutes.queueDetails, {
    ...profile.queueInclude,
    ...(request.mediaId === undefined ? {} : { [profile.detailParameter]: request.mediaId }),
  });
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
    map: (record) => mapQueueItem(profile, record, request.detail),
  });
  return page.items[0];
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
  return record === undefined ? undefined : mapQueueItem(profile, record, request.detail);
}

/**
 * How many rows one page of the download walk asks for. A tenth of the scan
 * bound, so a walk that reaches the bound has sent ten requests.
 */
const downloadWalkPageSize = defaultScanLimit / 10;

/**
 * What walking the queue for the downloads of some rows established.
 *
 * Neither refusal is a smaller answer. `cut_short` is a queue longer than the
 * scan bound, whose every row the walk cannot read. `unsettled` is a queue
 * that changed while it was read — a page that disagreed with the others about
 * the total, repeated a row, or ended before the total was reached — so the
 * rows the walk holds never stood in the queue together. A plan disclosing
 * either set would understate what a delete acts on.
 */
export type DownloadRows =
  | {
      readonly status: "complete";
      /**
       * Every row of the download each asked-about row belongs to, keyed by
       * that row's queue id. A row the walk did not find, or one naming no
       * download, has no entry.
       */
      readonly rows: ReadonlyMap<number, readonly QueueItem[]>;
    }
  | { readonly status: "cut_short" }
  | { readonly status: "unsettled" };

/**
 * Every queue row of the download each of some rows belongs to, whatever
 * record each names.
 *
 * One download can carry rows for several albums and several artists — a
 * compilation, a split release — and the queue route offers no download
 * filter, so the paged `queue` is walked page by page, rows of unknown artists
 * included, under the scan bound. A focused `queue/details` read is scoped to
 * one artist and would miss the rest, so it never establishes a download's
 * extent.
 *
 * The walk is complete only when its pages read one queue: every page reports
 * the same total, no row appears twice, and the distinct rows read reach that
 * total before any page comes back short. Lidarr 3.1.6.5079 sorts and pages
 * its whole queue in memory on every request, so a row can move between pages
 * as the queue changes; and a page past the end answers the last page again.
 * The walk is ordered by when each download was grabbed, which a download
 * keeps while it runs, rather than by time left, which changes as it runs —
 * no order Lidarr offers is fixed, so the checks above are what decide.
 */
export async function readDownloadRows(
  client: UpstreamClient,
  profile: MediaProfile,
  queueItemIds: ReadonlySet<number>,
  scanLimit = defaultScanLimit,
): Promise<DownloadRows> {
  const byDownload = new Map<string, QueueItem[]>();
  const selected = new Map<number, string>();
  const read = new Set<number>();
  const pageSize = Math.min(downloadWalkPageSize, scanLimit);
  let total: number | undefined;
  for (let page = 1; page <= Math.ceil(scanLimit / pageSize); page += 1) {
    const body = await client.get(mediaRoutes.queue, {
      ...profile.queueInclude,
      page,
      pageSize,
      sortKey: "added",
      sortDirection: "ascending",
    });
    const envelope = parseActivity(
      pagedEnvelope(queueRecordSchema),
      body,
      profile.application,
      mediaRoutes.queue,
    );
    const reported = count(envelope.totalRecords);
    if (reported === undefined || (total !== undefined && reported !== total)) {
      return { status: "unsettled" };
    }
    total = reported;
    if (total > scanLimit) {
      return { status: "cut_short" };
    }
    for (const record of envelope.records) {
      if (read.has(record.id)) {
        return { status: "unsettled" };
      }
      read.add(record.id);
      const identity = downloadIdentity(record.downloadId);
      if (identity === undefined) {
        continue;
      }
      if (queueItemIds.has(record.id)) {
        selected.set(record.id, identity);
      }
      const rows = byDownload.get(identity) ?? [];
      rows.push(mapQueueItem(profile, record, "summary"));
      byDownload.set(identity, rows);
    }
    if (read.size > total) {
      return { status: "unsettled" };
    }
    if (read.size === total) {
      return {
        status: "complete",
        rows: new Map(
          [...selected].map(([queueItemId, identity]) => [
            queueItemId,
            byDownload.get(identity) ?? [],
          ]),
        ),
      };
    }
    if (envelope.records.length < pageSize) {
      return { status: "unsettled" };
    }
  }
  return { status: "cut_short" };
}

/** Every queue row filed under one series or movie, in the order upstream listed them. */
export interface MediaQueueRows {
  readonly items: readonly QueueItem[];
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
    map: (record) => mapQueueItem(profile, record, detail),
  });
  // A row that names no title may be one of this title's — a season pack's
  // sibling, say — so the read is incomplete rather than merely smaller.
  const unowned = records.some((record) => mediaIdOf(profile, record) === undefined);
  return {
    items: page.items,
    truncated: unowned || page.hasMore || (page.warnings?.length ?? 0) > 0,
  };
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
): BlocklistRecord {
  const application = profile.application;
  const mediaId = mediaIdOf(profile, record);
  return {
    application,
    context: { application, blocklistRecordId: record.id },
    title: safeText(record.sourceTitle, maxTitleLength),
    date: safeLabel(record.date),
    media: mediaAssociation(profile, mediaId),
    episodes: levelAssociations((value) => episodeAssociation(profile, value), record.episodeIds),
    ...defined(
      "albums",
      levelAssociations((value) => albumAssociation(profile, value), record.albumIds),
    ),
    quality: qualityName(record.quality),
    protocol: protocolWord(profile, record.protocol),
    indexer: safeLabel(record.indexer),
    message: safeText(record.message),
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
    records.map((record) => mapBlocklistRecord(profile, record)),
    window,
    envelope.records.length,
    count(envelope.totalRecords),
  );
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
      label: safeLabel(volume.label) ?? safeLabel(volume.path?.split(/[\\/]/u).at(-1)),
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
    title: safeText(record.sourceTitle, maxTitleLength),
    media: mediaAssociation(profile, mediaId),
    episode: episodeAssociation(profile, record.episodeId),
    ...defined("album", albumAssociation(profile, record.albumId)),
    ...defined("track", levelAssociation(levelOf(profile, "track"), application, record.trackId)),
    quality: qualityName(record.quality),
    downloadIdentity: downloadIdentity(record.downloadId),
    successful: flag(record.successful),
    data: detail === "full" ? historyData(profile, record.data) : undefined,
  };
}

/** A history record's allowlisted data, with its protocol in the server's words. */
function historyData(profile: MediaProfile, bag: HistoryUpstream["data"]) {
  const data = mediaHistoryData(bag);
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
    mapMediaHistoryRecord(profile, record, request.detail);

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
