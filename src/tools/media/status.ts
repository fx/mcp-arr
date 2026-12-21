import type { MediaQueueRows } from "../../adapters/activity/media.js";
import {
  type MediaProfile,
  profileFor,
  type QueueSnapshot,
  readMediaHistory,
  readQueue,
  readQueueForMedia,
  readQueueSnapshot,
} from "../../adapters/activity/media.js";
import type { HistoryEventType, HistoryRecord, QueueItem } from "../../adapters/activity/model.js";
import { readQualityProfiles } from "../../adapters/library/changes.js";
import type { MediaApplication } from "../../adapters/library/model.js";
import { defaultScanLimit } from "../../adapters/library/paging.js";
import { runLibraryQuery } from "../../adapters/library/service.js";
import { type LibraryTitle, readRecordTitles } from "../../adapters/library/titles.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { UpstreamClient } from "../../http/client.js";
import type { PendingAction } from "../../state/download-claims.js";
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
  kindProfiles,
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
import { namedTitle, resolveTitle } from "./titles.js";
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
  readonly kind: TitleKind;
  readonly adapter: ApplicationAdapter;
  readonly record: LibraryTitle;
  readonly externalId: number;
  readonly title: string | undefined;
  readonly download: Download;
  readonly judgement: Judgement;
  /** The download's place in its own queue read. */
  readonly position: number;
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
 * Judges a listed download whose remedy may be `import` against the title's
 * own queue, read the way `media_fix` reads it, so the overview reports the
 * remedy a fix would apply: the queue page the overview listed it from holds
 * every title's rows and stops at its bound, and is not the read a fix
 * decides from.
 */
async function judgeListedImport(
  context: MediaContext,
  candidate: Candidate,
  warnings: string[],
): Promise<Judgement> {
  let siblings: { readonly downloads: readonly Download[]; readonly complete: boolean };
  try {
    const rows = await readQueueForMedia(
      candidate.adapter.client,
      candidate.record.id,
      profileFor(kindProfiles[candidate.kind].application),
      "summary",
    );
    siblings = {
      downloads: groupDownloads(rows.items, rows.verbatimIdentities),
      complete: !rows.truncated,
    };
  } catch {
    if (!warnings.includes(uncheckedWarning)) {
      warnings.push(uncheckedWarning);
    }
    return { state: "stuck", remedy: "none", reason: downloadReasons.checkFailed };
  }
  return judgeForStatus(
    context,
    candidate.adapter,
    candidate.kind,
    candidate.record.id,
    candidate.download,
    siblings,
    warnings,
  );
}

/** Downloads ordered stuck first, then by kind, then as their queues listed them. */
function byReportingOrder(left: Candidate, right: Candidate): number {
  const stuck =
    Number(right.judgement.state === "stuck") - Number(left.judgement.state === "stuck");
  return (
    stuck ||
    titleKinds.indexOf(left.kind) - titleKinds.indexOf(right.kind) ||
    left.position - right.position
  );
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
): Promise<{ readonly items: readonly QueueItem[]; readonly complete: boolean }> {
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
  /** Whether the queue was read to its end, so the candidates are every download in it. */
  readonly complete: boolean;
  readonly imported: readonly DatedTitle[];
  readonly upcoming: readonly DatedTitle[];
  readonly warnings: readonly string[];
}

type KindOutcome =
  | { readonly ok: true; readonly value: KindOverview }
  | { readonly ok: false; readonly error: MediaError };

/** A queue read that reached its end and held nothing, for a kind no download is reported as. */
const noQueue: { readonly items: readonly QueueItem[]; readonly complete: boolean } = {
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
 * reported as; and every other read is the kind's own.
 */
async function overviewOfApplication(
  context: MediaContext,
  group: OverviewGroup<TitleKind>,
): Promise<readonly (readonly [TitleKind, KindOutcome])[]> {
  const served = await applicationAdapter(context, group.application);
  if (!served.ok) {
    return group.kinds.map((kind) => [kind, { ok: false, error: served.error(kind) }] as const);
  }
  const adapter = served.adapter;
  await refreshPending(context, adapter);
  const queue =
    group.downloads === undefined
      ? undefined
      : readWholeQueue(adapter.client, profileFor(group.application));
  return Promise.all(
    group.kinds.map(
      async (kind) =>
        [
          kind,
          await overviewOfKind(
            context,
            kind,
            adapter,
            kind === group.downloads ? queue : undefined,
          ),
        ] as const,
    ),
  );
}

/**
 * Everything the overview reports about one kind: the downloads in its
 * application's queue, where its downloads are the ones that queue reports,
 * and its own imports and what is due.
 *
 * Every read here is a GET. A download's remedy is decided without the
 * import confirmation, which runs only for the downloads the overview
 * actually lists; the order the list is cut in needs only the state.
 */
async function overviewOfKind(
  context: MediaContext,
  kind: TitleKind,
  adapter: ApplicationAdapter,
  queueRead:
    | Promise<{ readonly items: readonly QueueItem[]; readonly complete: boolean }>
    | undefined,
): Promise<KindOutcome> {
  const declared = kindProfiles[kind];
  const application = declared.application;
  const profile = profileFor(application);
  const now = context.clock.now();
  const warnings: string[] = [];

  try {
    const [queue, titles, history, calendar] = await Promise.all([
      queueRead ?? noQueue,
      readRecordTitles(adapter.client, declared.record),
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

    const byId = new Map(titles.map((title) => [title.id, title]));
    const recordOf = (mediaId: number | undefined) =>
      mediaId === undefined ? undefined : byId.get(mediaId);
    const titleOf = (record: LibraryTitle) =>
      record.title === undefined ? undefined : publishedText(context, record.title);

    const associated: QueueItem[] = [];
    const unassociated: QueueItem[] = [];
    for (const item of queue.items) {
      (recordOf(item.context.mediaId)?.externalId === undefined ? unassociated : associated).push(
        item,
      );
    }
    // Counted as downloads, like everything else the overview counts.
    const strays = groupDownloads(unassociated).length;
    if (strays > 0) {
      warnings.push(unassociatedWarning(strays));
    }

    const candidates: Candidate[] = [];
    for (const [position, download] of groupDownloads(associated).entries()) {
      const record = recordOf(download.rows[0]?.context.mediaId);
      // A published kind's title is named by an integer id.
      if (typeof record?.externalId !== "number") {
        continue;
      }
      const claimed = pendingAction(context, download);
      candidates.push({
        kind,
        adapter,
        record,
        externalId: record.externalId,
        title: titleOf(record),
        download,
        // Provisional: an `import` is confirmed only for a listed download.
        judgement: provisionalJudgement(download, claimed),
        position,
      });
    }
    if (!queue.complete) {
      warnings.push(partialQueueWarning);
    }

    // One entry per title, at its latest import, newest first.
    const latest = new Map<number, { record: LibraryTitle; at: number }>();
    for (const event of history.records) {
      const record = recordOf(event.context.mediaId);
      const at = event.date === undefined ? Number.NaN : Date.parse(event.date);
      if (
        !importEvents.has(event.eventType) ||
        record?.externalId === undefined ||
        event.date === undefined ||
        Number.isNaN(at) ||
        at < now - importedWindowDays * day
      ) {
        continue;
      }
      const seen = latest.get(record.id);
      if (seen === undefined || at > seen.at) {
        latest.set(record.id, { record, at });
      }
    }
    if (!history.complete) {
      warnings.push(partialHistoryWarning);
    }
    const imported = [...latest.values()]
      .sort((left, right) => right.at - left.at)
      .map(({ record, at }) => ({
        ...namedTitle(kind, record.externalId as number, titleOf(record)),
        date: iso(at),
      }));

    // One entry per title and day, at the earliest instant that day.
    const due = new Map<string, { record: LibraryTitle; at: number; parts: NumberedPart[] }>();
    const items = calendar.data.view === "calendar" ? calendar.data.items : [];
    for (const event of items) {
      const record = recordOf(declared.recordOf(event.media));
      const at = dueWithin(declared.dueDates(event), now, now + upcomingWindowDays * day);
      if (record?.externalId === undefined || at === undefined) {
        continue;
      }
      const key = `${record.id}\u0000${isoDate(at)}`;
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
          ...namedTitle(kind, record.externalId as number, titleOf(record)),
          ...(label === undefined ? {} : { episodes: label }),
          date: iso(at),
        };
      });

    return {
      ok: true,
      value: { candidates, complete: queue.complete, imported, upcoming, warnings },
    };
  } catch (error) {
    return { ok: false, error: mediaErrorFor(kind, error) };
  }
}

/**
 * The judgement a download is ordered by: its classification, with a
 * provisional `import` standing in until {@link judgeForStatus} confirms or
 * refuses it. Only the state decides the order, and a provisional `import` is
 * stuck either way.
 */
function provisionalJudgement(download: Download, claimed: PendingAction | undefined): Judgement {
  const classified = classifyDownload(download, claimed);
  if (classified.state === "stuck" && classified.remedy === "import") {
    return { state: "stuck", remedy: "import", reason: downloadReasons.importable, files: [] };
  }
  return classified;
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
    if (kindProfiles[candidate.kind].label !== undefined) {
      labelled.set(partsKey(candidate), candidate);
    }
  }
  const parts = new Map<string, UnitParts | undefined>();
  await Promise.all(
    [...labelled].map(async ([key, candidate]) => {
      try {
        const units = kindProfiles[candidate.kind].units;
        parts.set(key, partsOf(await units.read(candidate.adapter.client, candidate.record)));
      } catch {
        parts.set(key, undefined);
      }
    }),
  );
  return parts;
}

/** The overview: every kind this deployment serves, each failing on its own. */
async function overview(context: MediaContext): Promise<StatusResult> {
  const kinds = configuredKinds(context, titleKinds);
  if (kinds.length === 0) {
    return {
      warnings: [],
      errors: titleKinds.map((kind) => mediaError(kind, "unconfigured_application")),
    };
  }

  // Each application read once, and each kind's outcome put back in kind order.
  const outcomes = new Map(
    (
      await Promise.all(
        overviewGroups(kinds, kindProfiles, downloadKindFor).map((group) =>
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
  const imported: DatedTitle[] = [];
  const upcoming: DatedTitle[] = [];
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

  const ordered = [...candidates].sort(byReportingOrder);
  const listed = ordered.slice(0, maxListedEntries);
  const parts = await labelPartsFor(listed);
  const downloads: ReportedDownload[] = [];
  for (const candidate of listed) {
    const judgement =
      candidate.judgement.state === "stuck" && candidate.judgement.remedy === "import"
        ? await judgeListedImport(context, candidate, warnings)
        : candidate.judgement;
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
  // Imports newest first and what is due soonest first, across both kinds.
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
export type DeclaredStatusResult = Omit<Declared<StatusResult>, "downloads"> & {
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
  return request === undefined ? overview(context) : titleStatus(context, request.kind, request.id);
}
