import type { MediaQueueRows } from "../../adapters/activity/media.js";
import {
  type MediaProfile,
  profileFor,
  type QueueSnapshot,
  readMediaHistory,
  readQueue,
  readQueueForMedia,
  readQueueSnapshot,
  sameQueueState,
} from "../../adapters/activity/media.js";
import type { HistoryEventType, HistoryRecord, QueueItem } from "../../adapters/activity/model.js";
import { readQualityProfiles } from "../../adapters/library/changes.js";
import type { MediaApplication } from "../../adapters/library/model.js";
import { defaultScanLimit } from "../../adapters/library/paging.js";
import { runLibraryQuery } from "../../adapters/library/service.js";
import type { LibraryTitle } from "../../adapters/library/titles.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { UpstreamClient } from "../../http/client.js";
import { maxPageSize } from "../schemas/common.js";
import type { MediaContext } from "./context.js";
import {
  classifyDownload,
  type Download,
  type DownloadTarget,
  downloadConflict,
  downloadLabel,
  downloadReasons,
  downloadTarget,
  type FileHoldExtent,
  fileHoldExtent,
  groupDownloads,
  type ImportGuard,
  importingOthers,
  type Judgement,
  judgeDownload,
  pendingAction,
  type QueueSnapshotRead,
  queueScopeOf,
  refreshPending,
  rememberFileHold,
  reportDownload,
  sourceGuard,
} from "./downloads.js";
import {
  distinctErrors,
  type MediaError,
  mediaError,
  mediaErrorFor,
  mediaErrorForCode,
} from "./errors.js";
import {
  type DeclaredKind,
  declaredKindProfiles,
  downloadKindFor,
  type QueueScope,
  type TitleKind,
  titleKinds,
} from "./kinds.js";
import { applicationAdapter, configuredKinds } from "./probe.js";
import { publishedText } from "./published-text.js";
import { type Resolution, resolutionOf, resolutions } from "./resolution.js";
import {
  type DatedTitle,
  maxListedEntries,
  type ReportedDownload,
  type StatusResult,
} from "./schemas.js";
import { canPublishTitleId, namedTitle, resolveTitle } from "./titles.js";
import {
  type NumberedPart,
  partsOf,
  type TitleId,
  type TitleUnit,
  type UnitParts,
} from "./units.js";

const day = 24 * 60 * 60 * 1000;

/** How far back the overview looks for imports. */
export const importedWindowDays = 7;

/** How far ahead the overview looks for what is due. */
export const upcomingWindowDays = 14;

/** The history events that put a file into the library. */
const importEvents: ReadonlySet<HistoryEventType> = new Set([
  "download_folder_imported",
  "series_folder_imported",
  "track_file_imported",
  "download_imported",
  "artist_folder_imported",
]);

const unassociatedWarning = (count: number): string =>
  `${count} download(s) in the queue belong to no title in the library and are not listed`;

/**
 * Warned when the queue was longer than the overview reads: the total then
 * counts exactly the downloads among the entries read.
 */
const partialQueueWarning =
  `the queue holds more than ${defaultScanLimit} entries, so downloads_total counts only ` +
  `the downloads among the first ${defaultScanLimit}; more may exist beyond them`;

const partialHistoryWarning =
  "the history was longer than could be read, so the imported list may be incomplete";

const partialCalendarWarning =
  "more is due than could be read, so the upcoming list may be incomplete";

const truncatedRowsWarning =
  "this title has more queue entries than could be read, so its downloads may be incomplete";

const omittedDownloadWarning =
  "one or more downloads were omitted because their titles could not be identified";

const uncheckedWarning = "a download's files could not be checked, so its remedy is none";

const unreadProfileWarning =
  "the resolution this title targets could not be read, so none is reported";

const unreadFilesWarning =
  "the resolutions of this title's files could not be read, so none are reported";

/** A download beside everything needed to report it, before the list is cut. */
interface Candidate {
  readonly kind: DeclaredKind;
  readonly adapter: ApplicationAdapter;
  readonly record: LibraryTitle;
  readonly externalId: TitleId;
  readonly title: string | undefined;
  readonly download: Download;
  readonly stuck: boolean;
  readonly snapshot?: QueueSnapshotRead | undefined;
  readonly extent?: FileHoldExtent | undefined;
}

/** The most history pages the overview reads looking for the week's imports. */
export const maxHistoryPages = 5;

/**
 * The history records back to an instant, newest first, through the paged
 * history read a recorded fixture covers.
 *
 * Pages are read until one holds a record older than the instant, or the
 * history ends, and at most {@link maxHistoryPages} of them. `complete` says
 * whether the read reached the instant; where the bound stopped it, older
 * imports inside the window may be missing.
 */
async function readRecentHistory(
  client: UpstreamClient,
  profile: MediaProfile,
  since: number,
): Promise<{ readonly records: readonly HistoryRecord[]; readonly complete: boolean }> {
  const records: HistoryRecord[] = [];
  for (let page = 0; page < maxHistoryPages; page += 1) {
    const read = await readMediaHistory(
      client,
      { offset: page * maxPageSize, pageSize: maxPageSize },
      { view: "history", detail: "summary", paging: { pageSize: maxPageSize } },
      profile,
    );
    records.push(...read.items);
    const older = read.items.some(
      (record) => record.date !== undefined && Date.parse(record.date) < since,
    );
    if (older || !read.hasMore) {
      return { records, complete: true };
    }
  }
  return { records, complete: false };
}

/** A list cut to the result bound, with the total it was cut from where it was cut. */
function bounded<TItem>(
  items: readonly TItem[],
  total: number = items.length,
): { readonly items: TItem[]; readonly total?: number } {
  const kept = items.slice(0, maxListedEntries);
  return total > kept.length ? { items: kept, total } : { items: kept };
}

function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

/** The UTC date of an instant, which is what the calendar view is asked for. */
function isoDate(milliseconds: number): string {
  return iso(milliseconds).slice(0, 10);
}

/**
 * The earliest of a calendar entry's dates inside `[from, to]`, if any. Which
 * dates an entry may be due on is its kind's to say.
 */
function dueWithin(
  dates: readonly (string | undefined)[],
  from: number,
  to: number,
): number | undefined {
  let best: number | undefined;
  for (const value of dates) {
    const at = value === undefined ? Number.NaN : Date.parse(value);
    if (!Number.isNaN(at) && at >= from && at <= to && (best === undefined || at < best)) {
      best = at;
    }
  }
  return best;
}

function warnAboutHold(warnings: string[], error: MediaError | undefined): void {
  if (error && !warnings.includes(error.remediation)) warnings.push(error.remediation);
}

/**
 * Judges a download as `media_fix` would, except that a failure to check an
 * import's files makes its remedy `none` here rather than failing the read:
 * status reports what a fix would do, and a fix that cannot check the files
 * imports nothing.
 */
async function judgeForStatus(
  context: MediaContext,
  adapter: ApplicationAdapter,
  kind: DeclaredKind,
  mediaId: number,
  download: Download,
  siblings: { readonly downloads: readonly Download[]; readonly complete: boolean },
  warnings: string[],
  snapshot?: QueueSnapshotRead,
  extent?: FileHoldExtent,
  target?: DownloadTarget,
): Promise<Judgement> {
  const claimed = pendingAction(context, download);
  // A regrouped download can also have an import, which takes precedence in its state.
  const conflict = downloadConflict(context, download, extent);
  warnAboutHold(warnings, conflict?.error);
  if (conflict && claimed === undefined) {
    return { state: "stuck", remedy: "none", reason: conflict.reason };
  }
  // For whole downloads consult the download claim before the entry claims.
  // The download itself may already be held, or its application at capacity.
  const whole =
    profileFor(declaredKindProfiles[kind].application).downloadScope.kind === "download";
  const guard: ImportGuard = {
    target,
    others: importingOthers(context, siblings.downloads, download),
    complete: siblings.complete,
    claimRefusal: whole ? context.claims.refusal(download.key) : undefined,
    snapshot,
    onFileCheck: (exclusive, shared) =>
      rememberFileHold(context, undefined, download, exclusive, shared),
    reserve: sourceGuard(context, download.key, "check", (error) => warnAboutHold(warnings, error)),
  };
  try {
    return await judgeDownload(adapter, kind, mediaId, download, claimed, guard);
  } catch {
    if (!target?.failedIdentity && !warnings.includes(uncheckedWarning)) {
      warnings.push(uncheckedWarning);
    }
    return { state: "stuck", remedy: "none", reason: downloadReasons.checkFailed };
  }
}

/**
 * Confirm listed remedies against the same scoped rows a fix would read.
 * A whole-download action must also agree with the one overview snapshot,
 * down to the original spelling of the id. A hold needs no further reads.
 */
async function judgeListed(
  context: MediaContext,
  candidate: Candidate,
  warnings: string[],
): Promise<Judgement> {
  const { adapter, kind, download, record, snapshot, extent } = candidate;
  // A hold used for sorting can have ended while checking an earlier item.
  const judgement = classifyDownload(download, pendingAction(context, download));
  if (!snapshot && (judgement.state !== "stuck" || judgement.remedy !== "import")) return judgement;
  const scope = queueScopeOf(kind, record);
  const actionable = judgement.state === "stuck" && judgement.remedy !== "none";
  if (!scope) return { state: "stuck", remedy: "none", reason: downloadReasons.extentUnread };

  let siblings: readonly Download[] = [];
  let complete = true;
  const checkRows =
    actionable &&
    (!snapshot || (download.rows.length === 1 && !downloadConflict(context, download, extent)));
  if (checkRows) {
    try {
      const rows = await readQueueForMedia(
        adapter.client,
        scope.mediaId,
        profileFor(declaredKindProfiles[kind].application),
        "summary",
      );
      // A new sibling of the same download can name another album. Check
      // the group before narrowing by album or we could miss that row.
      siblings = groupDownloads(rows.items, rows.verbatimIdentities);
      complete = !rows.truncated;
      if (snapshot) {
        const current = siblings.find((other) => other.key === download.key);
        const row = download.rows[0];
        const fresh = current?.rows[0];
        if (
          !row ||
          !fresh ||
          !scope.includes(fresh) ||
          current?.rows.length !== 1 ||
          row.context.queueItemId !== fresh.context.queueItemId ||
          !download.verbatimIdentity ||
          download.verbatimIdentity !== current.verbatimIdentity
        ) {
          return { state: "stuck", remedy: "none", reason: downloadReasons.extentUnread };
        }
        if (!sameQueueState(row, fresh)) {
          return { state: "stuck", remedy: "none", reason: downloadReasons.stateChanged };
        }
      }
    } catch {
      if (!warnings.includes(uncheckedWarning)) warnings.push(uncheckedWarning);
      return { state: "stuck", remedy: "none", reason: downloadReasons.checkFailed };
    }
  }
  return judgeForStatus(
    context,
    adapter,
    kind,
    scope.mediaId,
    download,
    { downloads: siblings, complete },
    warnings,
    snapshot,
    extent,
    downloadTarget(context, adapter, kind, scope, download),
  );
}

interface OverviewQueue {
  readonly items: readonly QueueItem[];
  readonly complete: boolean;
  readonly verbatimIdentities?: ReadonlyMap<number, string> | undefined;
  readonly snapshot?: QueueSnapshotRead;
}

/**
 * Every queue row of one kind, page by page, up to the scan bound the rest of
 * the activity layer reads under, so the overview can count downloads rather
 * than rows. `complete` says whether the read reached the
 * queue's end; where the bound stopped it, rows beyond it were not read.
 */
async function readWholeQueue(
  client: UpstreamClient,
  profile: MediaProfile,
  snapshot: (activity: MediaProfile) => ReturnType<typeof readQueueSnapshot>,
): Promise<OverviewQueue> {
  if (profile.downloadScope.kind === "download") {
    const { items, truncated, verbatimIdentities } = (await snapshot(profile)).summary();
    return { items, complete: !truncated, verbatimIdentities, snapshot };
  }
  const items: QueueItem[] = [];
  const seen = new Set<number>();
  for (let offset = 0; offset < defaultScanLimit; offset += maxPageSize) {
    const page = await readQueue(
      client,
      { offset, pageSize: maxPageSize },
      { view: "queue", detail: "summary", paging: { pageSize: maxPageSize } },
      profile,
    );
    // A queue that moved between pages can list a row twice; it is one row.
    for (const item of page.items) {
      if (!seen.has(item.context.queueItemId)) {
        seen.add(item.context.queueItemId);
        items.push(item);
      }
    }
    if (!page.hasMore) {
      return { items, complete: true };
    }
  }
  return { items, complete: false };
}

interface KindOverview {
  readonly candidates: readonly Candidate[];
  readonly imported: readonly Declared<DatedTitle>[];
  readonly upcoming: readonly Declared<DatedTitle>[];
  readonly warnings: readonly string[];
}

type KindOutcome =
  | { readonly ok: true; readonly value: KindOverview }
  | { readonly ok: false; readonly error: MediaError };

/** A queue read that reached its end and held nothing, for a kind no download is reported as. */
const noQueue: OverviewQueue = {
  items: [],
  complete: true,
};

/** No history, for a kind whose application files its imports under another kind. */
const noHistory: { readonly records: readonly HistoryRecord[]; readonly complete: boolean } = {
  records: [],
  complete: true,
};

/** No queue rows, for a title of a kind whose application files its rows under another kind. */
const noRows: MediaQueueRows = { items: [], truncated: false };

/** The configured kinds one application serves, and the one its downloads are reported as. */
export interface OverviewGroup<TKind extends string> {
  readonly application: MediaApplication;
  /** Never empty, in the order the kinds were given. */
  readonly kinds: readonly TKind[];
  /** Absent where the kind the application's downloads are reported as is not among them. */
  readonly downloads?: TKind | undefined;
}

/**
 * The kinds grouped by the application that serves them, in the order the
 * applications are first met, so each application's queue is read once and
 * its downloads are reported as exactly one kind — the one the application's
 * downloads are declared as — however many kinds it serves.
 */
export function overviewGroups<TKind extends string>(
  kinds: readonly TKind[],
  profiles: Readonly<Record<TKind, { readonly application: MediaApplication }>>,
  downloadKinds: Readonly<Record<MediaApplication, TKind | null>>,
): readonly OverviewGroup<TKind>[] {
  const groups = new Map<MediaApplication, TKind[]>();
  for (const kind of kinds) {
    const application = profiles[kind].application;
    groups.set(application, [...(groups.get(application) ?? []), kind]);
  }
  return [...groups].map(([application, served]) => {
    const downloads = downloadKinds[application];
    return {
      application,
      kinds: served,
      ...(downloads !== null && served.includes(downloads) ? { downloads } : {}),
    };
  });
}

/**
 * Everything the overview reports about the kinds of one application, in the
 * group's order: its instance is probed, and what this process waits on there
 * refreshed, once; its queue is read once, for the kind its downloads are
 * reported as. The same kind owns the overview's imports and calendar.
 */
async function overviewOfApplication(
  context: MediaContext,
  group: OverviewGroup<DeclaredKind>,
): Promise<readonly (readonly [DeclaredKind, KindOutcome])[]> {
  const served = await applicationAdapter(context, group.application);
  if (!served.ok) {
    return group.kinds.map((kind) => [kind, { ok: false, error: served.error(kind) }] as const);
  }
  const adapter = served.adapter;
  let whole: ReturnType<typeof readQueueSnapshot> | undefined;
  const snapshot = (activity: MediaProfile) => {
    whole ??= readQueueSnapshot(adapter.client, activity);
    return whole;
  };
  await refreshPending(context, adapter, snapshot);

  // Shared calendars name the same units as the queue. An album release
  // is one due title, even when its artist is also served.
  if (group.downloads !== undefined) {
    const queue = readWholeQueue(adapter.client, profileFor(group.application), snapshot);
    return [[group.downloads, await overviewOfKind(context, group.downloads, adapter, queue)]];
  }
  return Promise.all(
    group.kinds.map(
      async (kind) => [kind, await overviewOfKind(context, kind, adapter, undefined)] as const,
    ),
  );
}

/**
 * Everything the overview reports about one kind: the downloads in its
 * application's queue, where its downloads are the ones that queue reports,
 * and its own imports and what is due.
 *
 * File and target checks run only for listed downloads. Only the state
 * decides the order the list is cut in.
 */
async function overviewOfKind(
  context: MediaContext,
  kind: DeclaredKind,
  adapter: ApplicationAdapter,
  queueRead: Promise<OverviewQueue> | undefined,
): Promise<KindOutcome> {
  const declared = declaredKindProfiles[kind];
  const application = declared.application;
  const profile = profileFor(application);
  const now = context.clock.now();
  const warnings: string[] = [];

  try {
    const [queue, history, calendar] = await Promise.all([
      queueRead ?? noQueue,
      // History rows are filed under the same records as the queue's, so
      // only the kind that owns them reads them.
      queueRead === undefined
        ? noHistory
        : readRecentHistory(adapter.client, profile, now - importedWindowDays * day),
      runLibraryQuery(application, adapter.client, {
        view: "calendar",
        detail: "summary",
        paging: { pageSize: maxPageSize },
        // The view takes inclusive dates; the instants are cut to the window below.
        start: isoDate(now),
        end: isoDate(now + upcomingWindowDays * day),
      }),
    ]);
    if (calendar.status === "error") {
      return { ok: false, error: mediaErrorForCode(kind, calendar.error.code) };
    }

    const entries = calendar.data.view === "calendar" ? calendar.data.items : [];
    const library = declared.library;
    const recent = history.records.flatMap((event) => {
      const at = event.date === undefined ? Number.NaN : Date.parse(event.date);
      return importEvents.has(event.eventType) && at >= now - importedWindowDays * day && at <= now
        ? [{ event, at }]
        : [];
    });
    const wanted = new Set(
      [
        ...queue.items.map(library.activityId),
        ...recent.map(({ event }) => library.activityId(event)),
        ...entries.map((event) => declared.recordOf(event.media)),
      ].filter((id): id is number => id !== undefined),
    );
    const titles = await library.readByIds(adapter.client, [...wanted]);
    type Identified = LibraryTitle & { readonly externalId: TitleId };
    const byId = new Map<number, Identified>();
    for (const title of titles) {
      if (!wanted.has(title.id)) continue;
      const id = declared.identity.schema.safeParse(title.externalId);
      if (id.success && canPublishTitleId(context, id.data) && library.held(title)) {
        byId.set(title.id, { ...title, externalId: id.data });
      }
    }
    const recordOf = (mediaId: number | undefined) =>
      mediaId === undefined ? undefined : byId.get(mediaId);
    const activityRecord = (item: QueueItem | HistoryRecord) => {
      const record = recordOf(library.activityId(item));
      return record?.parent && record.parent.id !== item.context.mediaId ? undefined : record;
    };
    const titleOf = (record: LibraryTitle) =>
      record.title === undefined ? undefined : publishedText(context, record.title);

    // Where an action affects one row, an unassociated row cannot lend
    // its status to a different row. Whole downloads keep every sibling.
    const associated: QueueItem[] = [];
    const unassociated: QueueItem[] = [];
    for (const row of queue.items) {
      (queue.snapshot || activityRecord(row) ? associated : unassociated).push(row);
    }
    const downloads = groupDownloads(associated, queue.verbatimIdentities);
    const extent = queue.snapshot && (await fileHoldExtent(context, downloads, queue.snapshot));
    const candidates: Candidate[] = [];
    let strays = groupDownloads(unassociated).length;
    for (const download of downloads) {
      // Keep every sibling, including rows that cannot be named. An unknown
      // album cannot turn a compilation into a single-album replacement.
      const record = download.rows.map(activityRecord).find((title) => title !== undefined);
      if (!record) {
        strays++;
        warnAboutHold(warnings, downloadConflict(context, download, extent)?.error);
        continue;
      }
      candidates.push({
        kind,
        adapter,
        record,
        externalId: record.externalId,
        title: titleOf(record),
        download,
        stuck: classifyDownload(download, pendingAction(context, download)).state === "stuck",
        snapshot: queue.snapshot,
        extent,
      });
    }
    if (strays > 0) warnings.push(unassociatedWarning(strays));
    if (!queue.complete) {
      warnings.push(
        queue.snapshot
          ? "the queue could not be read in full, so only known downloads are counted"
          : partialQueueWarning,
      );
    }

    // One entry per title, at its latest import, newest first.
    const latest = new Map<TitleId, { record: Identified; at: number }>();
    for (const { event, at } of recent) {
      const record = activityRecord(event);
      if (!record) continue;
      const seen = latest.get(record.externalId);
      if (seen === undefined || at > seen.at) {
        latest.set(record.externalId, { record, at });
      }
    }
    if (!history.complete) {
      warnings.push(partialHistoryWarning);
    }
    const imported = [...latest.values()]
      .sort((left, right) => right.at - left.at)
      .map(({ record, at }) => ({
        ...namedTitle(kind, record.externalId, titleOf(record)),
        date: iso(at),
      }));

    // One entry per title and day, at the earliest instant that day.
    const due = new Map<string, { record: Identified; at: number; parts: NumberedPart[] }>();
    for (const event of entries) {
      const record = recordOf(declared.recordOf(event.media));
      const at = dueWithin(declared.dueDates(event), now, now + upcomingWindowDays * day);
      if (!record || at === undefined || library.matchesEntry?.(event.media, record) === false) {
        continue;
      }
      const key = `${record.externalId}\u0000${isoDate(at)}`;
      const entry = due.get(key) ?? { record, at, parts: [] };
      entry.at = Math.min(entry.at, at);
      const part = declared.label?.ofEntry(event.media);
      if (part !== undefined) {
        entry.parts.push(part);
      }
      due.set(key, entry);
    }
    if (calendar.continuation.hasMore || calendar.warnings.length > 0) {
      warnings.push(partialCalendarWarning);
    }
    const upcoming = [...due.values()]
      .sort((left, right) => left.at - right.at)
      .map(({ record, at, parts }) => {
        const label = declared.label?.render(parts);
        return {
          ...namedTitle(kind, record.externalId, titleOf(record)),
          ...(label === undefined ? {} : { episodes: label }),
          date: iso(at),
        };
      });

    return {
      ok: true,
      value: { candidates, imported, upcoming, warnings },
    };
  } catch (error) {
    return { ok: false, error: mediaErrorFor(kind, error) };
  }
}

/** The key one title's parts are held under: its kind and its library record. */
function partsKey(candidate: Candidate): string {
  return `${candidate.kind}\u0000${candidate.record.id}`;
}

/**
 * The parts the downloads a list reports are labelled with, one read of its
 * units per title of a kind that labels them.
 */
async function labelPartsFor(
  candidates: readonly Candidate[],
): Promise<ReadonlyMap<string, UnitParts | undefined>> {
  const labelled = new Map<string, Candidate>();
  for (const candidate of candidates) {
    if (declaredKindProfiles[candidate.kind].label !== undefined) {
      labelled.set(partsKey(candidate), candidate);
    }
  }
  const parts = new Map<string, UnitParts | undefined>();
  await Promise.all(
    [...labelled].map(async ([key, candidate]) => {
      try {
        const units = declaredKindProfiles[candidate.kind].units;
        parts.set(key, partsOf(await units.read(candidate.adapter.client, candidate.record)));
      } catch {
        parts.set(key, undefined);
      }
    }),
  );
  return parts;
}

/** The overview: every kind this deployment serves, each failing on its own. */
export async function readOverview(
  context: MediaContext,
  available: readonly DeclaredKind[],
): Promise<DeclaredStatusResult> {
  const kinds = configuredKinds(context, available);
  if (kinds.length === 0) {
    return {
      warnings: [],
      errors: available.map((kind) => mediaError(kind, "unconfigured_application")),
    };
  }

  // Each application read once, and each kind's outcome put back in kind order.
  const outcomes = new Map(
    (
      await Promise.all(
        overviewGroups(kinds, declaredKindProfiles, downloadKindFor).map((group) =>
          overviewOfApplication(context, group),
        ),
      )
    ).flat(),
  );
  const overviews = kinds.flatMap((kind) => {
    const outcome = outcomes.get(kind);
    return outcome === undefined ? [] : [outcome];
  });
  const warnings: string[] = [];
  const errors: MediaError[] = [];
  const candidates: Candidate[] = [];
  const imported: Declared<DatedTitle>[] = [];
  const upcoming: Declared<DatedTitle>[] = [];
  for (const outcome of overviews) {
    if (!outcome.ok) {
      errors.push(outcome.error);
      continue;
    }
    candidates.push(...outcome.value.candidates);
    imported.push(...outcome.value.imported);
    upcoming.push(...outcome.value.upcoming);
    warnings.push(...outcome.value.warnings);
  }

  if (errors.length === overviews.length) {
    // No kind answered, so there is nothing to list, not an empty list.
    return { kinds, warnings: [], errors: distinctErrors(errors) };
  }

  // Stable sort preserves the declared kind order and each queue's order.
  const ordered = candidates.sort((left, right) => Number(right.stuck) - Number(left.stuck));
  for (const { download, extent } of ordered.slice(maxListedEntries)) {
    warnAboutHold(warnings, downloadConflict(context, download, extent)?.error);
  }
  const listed = ordered.slice(0, maxListedEntries);
  const parts = await labelPartsFor(listed);
  const downloads: Declared<ReportedDownload>[] = [];
  for (const candidate of listed) {
    const judgement = await judgeListed(context, candidate, warnings);
    const episodes = downloadLabel(
      candidate.kind,
      candidate.download,
      parts.get(partsKey(candidate)),
      warnings,
    );
    downloads.push(
      reportDownload(
        namedTitle(candidate.kind, candidate.externalId, candidate.title),
        candidate.download,
        judgement,
        episodes,
      ),
    );
  }

  // Downloads, never rows: a season pack listed once per episode counts once.
  const cutDownloads = bounded(downloads, ordered.length);
  // Imports newest first and what is due soonest first, across all kinds.
  const cutImported = bounded(
    [...imported].sort((left, right) => Date.parse(right.date) - Date.parse(left.date)),
  );
  const cutUpcoming = bounded(
    [...upcoming].sort((left, right) => Date.parse(left.date) - Date.parse(right.date)),
  );
  return {
    kinds,
    downloads: cutDownloads.items,
    ...(cutDownloads.total === undefined ? {} : { downloads_total: cutDownloads.total }),
    imported: cutImported.items,
    ...(cutImported.total === undefined ? {} : { imported_total: cutImported.total }),
    upcoming: cutUpcoming.items,
    ...(cutUpcoming.total === undefined ? {} : { upcoming_total: cutUpcoming.total }),
    warnings: [...new Set(warnings)],
    errors: distinctErrors(errors),
  };
}

/**
 * The earliest of these instants still to come, written by this server: a
 * date is published as the instant it parses to, never as the text an
 * instance sent.
 */
function earliestAfter(values: readonly (string | undefined)[], now: number): string | undefined {
  let best: number | undefined;
  for (const value of values) {
    const at = value === undefined ? Number.NaN : Date.parse(value);
    if (!Number.isNaN(at) && at > now && (best === undefined || at < best)) {
      best = at;
    }
  }
  return best === undefined ? undefined : iso(best);
}

function distinctResolutions(pixels: readonly number[]): Resolution[] {
  const found = new Set(pixels.map(resolutionOf).filter((value) => value !== undefined));
  return resolutions.filter((resolution) => found.has(resolution));
}

/** A result naming a title of a kind that may not be published yet. */
type Declared<TResult> = Omit<TResult, "kind" | "id"> & {
  readonly kind?: DeclaredKind | undefined;
  readonly id?: TitleId | undefined;
};

/** A status result for a kind that may not be published yet, naming it as the call did. */
export type DeclaredStatusResult = Omit<
  Declared<StatusResult>,
  "downloads" | "imported" | "upcoming" | "kinds"
> & {
  readonly kinds?: readonly DeclaredKind[] | undefined;
  readonly imported?: readonly Declared<DatedTitle>[] | undefined;
  readonly upcoming?: readonly Declared<DatedTitle>[] | undefined;
  readonly downloads?: readonly Declared<ReportedDownload>[] | undefined;
};

/**
 * One title's status. A blocked album import may need a reprocess to check
 * its mapping, but only a fix sends an import command.
 */
async function titleStatus(
  context: MediaContext,
  kind: DeclaredKind,
  id: TitleId,
): Promise<DeclaredStatusResult> {
  const resolved = await resolveTitle(context, kind, id, "include_merged");
  if (!resolved.ok) {
    return { warnings: [], errors: [resolved.error] };
  }
  const declared = declaredKindProfiles[kind];
  const record = resolved.record;
  // A record the kind does not count as held — an album its application keeps
  // unmonitored — is not in the library either; one that does not say whether
  // it is held is an answer this server cannot read.
  let queue: QueueScope | undefined;
  let monitored: boolean | undefined;
  try {
    if (record === undefined || !declared.library.held(record)) {
      return { kind, id, in_library: false, warnings: [], errors: [] };
    }
    queue = queueScopeOf(kind, record);
    monitored = declared.library.monitored(record);
  } catch (error) {
    return {
      ...namedTitle(kind, id, resolved.title),
      warnings: [],
      errors: [mediaErrorFor(kind, error)],
    };
  }
  const adapter = resolved.adapter;
  // Refresh and the subsequent judgements can share one complete read of
  // this application's queue. A failed or incomplete read leaves the next
  // download free to try again. A fix always takes its own fresh read.
  let whole: QueueSnapshot | undefined;
  const snapshot: QueueSnapshotRead = async (activity) => {
    const read = whole ?? (await readQueueSnapshot(adapter.client, activity));
    if (read.status === "complete") {
      whole = read;
    }
    return read;
  };
  await refreshPending(context, adapter, snapshot);
  const application = declared.application;
  const axis = declared.qualityAxis;
  const now = context.clock.now();
  const warnings: string[] = [];

  let rows: Awaited<ReturnType<typeof readQueueForMedia>>;
  let units: readonly TitleUnit[];
  try {
    [rows, units] = await Promise.all([
      // Only a title of a kind the queue files its rows under has rows there,
      // and of them only its own.
      queue === undefined
        ? noRows
        : readQueueForMedia(adapter.client, queue.mediaId, profileFor(application), "summary"),
      declared.units.read(adapter.client, record),
    ]);
  } catch (error) {
    return {
      ...namedTitle(kind, id, resolved.title),
      warnings: [],
      errors: [mediaErrorFor(kind, error)],
    };
  }
  if (rows.truncated) {
    warnings.push(truncatedRowsWarning);
  }

  // A kind with no quality axis has no resolution to report.
  const [target, files] = await Promise.all([
    (async () => {
      if (axis === undefined) {
        return undefined;
      }
      try {
        const profiles = await readQualityProfiles(adapter.client, application);
        const profile = profiles.find((candidate) => candidate.id === record.qualityProfileId);
        if (profile === undefined) {
          warnings.push(unreadProfileWarning);
          return undefined;
        }
        return axis(profile);
      } catch {
        warnings.push(unreadProfileWarning);
        return undefined;
      }
    })(),
    (async () => {
      if (axis === undefined) {
        return undefined;
      }
      try {
        return distinctResolutions(await declared.units.fileResolutions(adapter.client, record));
      } catch {
        warnings.push(unreadFilesWarning);
        return undefined;
      }
    })(),
  ]);

  // Missing is what the library is after: a released unit it monitors that
  // has no file.
  let have = 0;
  let missing = 0;
  for (const unit of units) {
    if (unit.hasFile === true) {
      have += 1;
    } else if (unit.monitored && unit.hasFile === false && unit.released(now)) {
      missing += 1;
    }
  }
  const nextDue = earliestAfter(
    units.flatMap((unit) => unit.dates),
    now,
  );

  const parts = partsOf(units);
  const scoped = queue;
  const downloads = groupDownloads(
    scoped === undefined ? [] : rows.items.filter((row) => scoped.includes(row)),
    rows.verbatimIdentities,
  );
  const extent = await fileHoldExtent(context, downloads, snapshot);
  const reported: Declared<ReportedDownload>[] = [];
  for (const download of downloads.slice(0, maxListedEntries)) {
    const target = downloadTarget(context, adapter, kind, scoped, download);
    const judgement = await judgeForStatus(
      context,
      adapter,
      kind,
      scoped?.mediaId ?? record.id,
      download,
      { downloads, complete: !rows.truncated },
      warnings,
      snapshot,
      extent,
      target,
    );
    const title = scoped?.reportAs
      ? await target?.title().catch(() => undefined)
      : namedTitle(kind, id, resolved.title);
    if (!title) {
      if (!warnings.includes(omittedDownloadWarning)) warnings.push(omittedDownloadWarning);
      continue;
    }
    reported.push(
      reportDownload(title, download, judgement, downloadLabel(kind, download, parts, warnings)),
    );
  }
  // The list is capped but a hold on an omitted download may still need
  // attention. Use the scoped queue and refreshed claims alone, without
  // scanning the files or re-reading the queue for any omitted download.
  for (const download of downloads.slice(maxListedEntries)) {
    warnAboutHold(warnings, downloadConflict(context, download, extent)?.error);
  }
  const cut = bounded(reported, downloads.length);

  return {
    ...namedTitle(kind, id, resolved.title),
    in_library: true,
    ...(monitored === undefined ? {} : { monitored }),
    ...(target === undefined ? {} : { resolution: target }),
    ...(files === undefined ? {} : { file_resolutions: files }),
    have,
    missing,
    ...(nextDue === undefined ? {} : { next_due: nextDue }),
    downloads: cut.items,
    ...(cut.total === undefined ? {} : { downloads_total: cut.total }),
    warnings,
    errors: [],
  };
}

export interface StatusRequest {
  readonly kind?: TitleKind | undefined;
  readonly id?: number | undefined;
}

/** The overview, or one title's status. Nothing here changes anything upstream. */
export function readStatus(
  context: MediaContext,
  request: { readonly kind: TitleKind; readonly id: number } | undefined,
): Promise<StatusResult>;
export function readStatus(
  context: MediaContext,
  request: { readonly kind: DeclaredKind; readonly id: TitleId },
): Promise<DeclaredStatusResult>;
export function readStatus(
  context: MediaContext,
  request: { readonly kind: DeclaredKind; readonly id: TitleId } | undefined,
): Promise<DeclaredStatusResult> {
  return request === undefined
    ? readOverview(context, titleKinds)
    : titleStatus(context, request.kind, request.id);
}
