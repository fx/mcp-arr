import { z } from "zod";
import type { UpstreamBody, UpstreamClient } from "../../http/client.js";
import { isUpstreamError, UpstreamError } from "../../http/errors.js";
import type { MessageRedaction } from "../../state/jobs.js";
import { folderPrefix } from "../../state/title-locks.js";
import { createToolError, type ToolError, toolErrorForThrown } from "../../tools/errors.js";
import { operatorConflict } from "../../tools/import-refusals.js";
import { readAcceptedCommand, type StartedCommand } from "../acquisition/commands.js";
import { literalRedaction } from "../acquisition/parse.js";
import type { JudgedDownload } from "../activity/media.js";
import { downloadIdentity } from "../activity/parse.js";
import { matchesCommandName } from "../activity/shared.js";
import type { MediaApplication } from "../library/model.js";
import { queryDigest } from "../library/paging.js";
import { count, optionalUpstreamId, parseUpstream, upstreamId } from "../library/parse.js";
import {
  levelOf,
  manualImportCommandName,
  mediaApplicationProfiles,
} from "../media-application.js";
import { UnservedOperationError } from "../unserved.js";
import {
  type CandidateOrigin,
  candidateRowsSchema,
  contextRows,
  decidedAlbumRow,
  fileIdentity,
  type ImportScanContext,
  importFileFields,
  isContextRow,
  knownLiterals,
  manualImportRoute,
  mapAlbumCandidates,
  mapCandidate,
  maxAlbumGroupMembers,
  type RecoverRowsResult,
  recoverCandidateRows,
  summarizeAlbumGroups,
  type UpstreamCandidate,
  type UpstreamMappingPatch,
} from "./candidates.js";
import type { ImportMode } from "./execute.js";
import {
  type ImportAlbumGroup,
  type ImportCandidate,
  type ImportContextRow,
  isRecordIdentifier,
  type QualityRevision,
  type SelectedMapping,
} from "./model.js";

/**
 * Reprocessing for an application that judges an import by album.
 *
 * Lidarr 3.1.6.5079's reprocess groups the rows it is sent by album and
 * identifies each group against its first row's artist, album, and release; it
 * ignores the track mapping it is sent and answers with its own; and it adds
 * the album's tracks already in the library to each group as context rows. So
 * a correction is reprocessed for the album's whole group, never one file of
 * it, and a group whose rows would name two releases is never sent, since some
 * of its rows would be judged against a release the caller did not choose.
 */

/** What reprocessing one album group answered. */
export type AlbumReprocessResult =
  | {
      readonly status: "ok";
      readonly candidates: readonly ImportCandidate[];
      readonly context: readonly ImportContextRow[];
      readonly albums: readonly ImportAlbumGroup[];
    }
  | { readonly status: "absent" | "unmapped" | "refused"; readonly error: ToolError };

/** The hint of an album that no tool of this server can import. */
export const importByHandRemediation =
  "Someone has to import this album in the application itself.";

function refused(
  application: MediaApplication,
  code: "stale_reference" | "invalid_input" | "conflict",
  message: string,
): AlbumReprocessResult {
  return {
    status: code === "stale_reference" ? "absent" : "refused",
    error: createToolError({ code, message: `${application}: ${message}`, application }),
  };
}

/**
 * Why a fresh scan no longer shows the albums of the named files whole, as
 * the scan maps them and as a correction names them: it was cut short by the
 * scan limit, it names a file of one without a path, or it holds a file of one
 * the request does not name.
 */
function albumChanged(
  application: MediaApplication,
  found: Extract<RecoverRowsResult, { readonly status: "ok" }>,
  named: ReadonlySet<string>,
  identities: Iterable<string>,
  targets: readonly (number | undefined)[],
): ToolError | undefined {
  const byHand = (message: string): ToolError => ({
    ...createToolError({
      code: "conflict",
      message: `${application}: ${message}`,
      application,
      remediation: importByHandRemediation,
    }),
    recoverable: false,
  });
  if (found.cut) {
    return byHand(
      "this download or folder holds more files than one scan reads, so an album of it cannot be shown whole; import it from the application itself",
    );
  }
  const albums = new Set([...[...identities].map((id) => found.candidates.get(id)), ...targets]);
  if ([...albums].some((album) => found.pathless.has(album))) {
    return byHand(
      "the application names a file of this album without a path, so the album cannot be shown whole; import it from the application itself",
    );
  }
  for (const [identity, album] of found.candidates) {
    if (albums.has(album) && !named.has(identity)) {
      return createToolError({
        code: "stale_reference",
        message: `${application}: a file of this album that the request does not name is now there; inspect it again`,
        application,
      });
    }
  }
  return undefined;
}

/**
 * Re-decides one album's whole group with a correction applied to every row.
 *
 * The group is every candidate of the album its inspection returned, found
 * again by one re-scan of their origin, so what the application validates is
 * the group it would import. The correction — an artist, an album, a release,
 * a quality, or a release group — is applied to every row, which is how a
 * group whose rows named two releases is mapped to the one the caller chose; a
 * reprocess that would still name two releases for the album is refused with
 * nothing sent. Context rows are never sent: the application adds them again
 * itself, and they come back set apart from the candidates.
 */
export async function reprocessAlbumGroup(
  client: UpstreamClient,
  application: MediaApplication,
  origin: CandidateOrigin,
  identities: readonly string[],
  patch: UpstreamMappingPatch,
  /** The digest of the download a tracked group was inspected from. */
  download?: string | undefined,
): Promise<AlbumReprocessResult> {
  if (mediaApplicationProfiles[application].importUnit !== "album") {
    throw new UnservedOperationError(application, "an album reprocess");
  }
  if (identities.length > maxAlbumGroupMembers) {
    return refused(
      application,
      "invalid_input",
      `this album has more than ${String(maxAlbumGroupMembers)} files, more than one reprocess is sent for`,
    );
  }
  const found = await recoverCandidateRows(client, application, origin, new Set(identities));
  if (found.status !== "ok") {
    return found;
  }
  // A queue row that names another download now holds files nobody inspected.
  if (
    origin.sourceKind === "tracked_download" &&
    downloadIdentity(found.context.downloadId) !== download
  ) {
    return refused(
      application,
      "stale_reference",
      "this album's queue row names another download than the one it was inspected from; inspect it again",
    );
  }
  const changed = albumChanged(application, found, new Set(identities), identities, [
    patch.albumId,
  ]);
  if (changed !== undefined) {
    return { status: changed.code === "stale_reference" ? "absent" : "refused", error: changed };
  }
  // In the order the re-scan lists them, which is the instance's own.
  const members = [...found.rows.values()];
  if (members.length !== new Set(identities).size) {
    return refused(
      application,
      "stale_reference",
      "a file of this album is no longer where it was inspected; inspect it again",
    );
  }

  const elements = members.map((member) =>
    importFileFields(found.context, member.row, member.path, patch),
  );
  // A row names the album group it is judged in by its artist and its album,
  // so one that names neither after the correction belongs to no group and
  // is not sent: the caller corrects the artist or the album first.
  const profile = mediaApplicationProfiles[application];
  const albumField = levelOf(profile, "album")?.field;
  if (
    elements.some(
      (element) =>
        element[profile.record.field] === undefined ||
        albumField === undefined ||
        element[albumField] === undefined,
    )
  ) {
    return refused(
      application,
      "invalid_input",
      `a file of this album is mapped to no ${profile.record.kind} or no album; correct the ${profile.record.kind} and the album it belongs to`,
    );
  }
  const releases = new Set(elements.map((element) => JSON.stringify(element.albumReleaseId)));
  if (releases.size > 1) {
    return refused(
      application,
      "invalid_input",
      "this album's files name more than one release; name the one release every file should take",
    );
  }

  const answered = parseUpstream(
    candidateRowsSchema,
    await client.post(manualImportRoute, elements),
    application,
    manualImportRoute,
  );
  // Each answered candidate row is read over the scan row it re-decides, so a
  // field the answer does not state, its rejections apart, keeps what the scan
  // reported.
  const decided = answered.map((row) => {
    const scanned = members.find((member) => member.path === row.path);
    return isContextRow(row) || scanned === undefined ? row : decidedAlbumRow(scanned.row, row);
  });
  const candidates = mapAlbumCandidates(found.context, decided, client.carriesConfiguredKey);
  const context = contextRows(found.context, decided, client.carriesConfiguredKey);
  return {
    status: "ok",
    candidates,
    context,
    albums: summarizeAlbumGroups(candidates, context),
  };
}

/** One candidate of an album an import names, by what its reference retained. */
export interface AlbumMemberRequest {
  readonly origin: CandidateOrigin;
  /** The digest of the file the reference stands for. */
  readonly identity: string;
  /** The digest of the download a tracked candidate's scan read, where it read one. */
  readonly downloadIdentity?: string | undefined;
  /** The file's size when it was inspected; a file of another size is another file. */
  readonly sizeBytes?: number | undefined;
  /**
   * The quality and release group the file was inspected with, by name. Where
   * the patch corrects neither, the scan's must still say the same.
   */
  readonly inspected?: SelectedMapping | undefined;
  /** The revision of the quality the file was inspected with, corrected or not. */
  readonly revision?: QualityRevision | undefined;
  /**
   * The digest of the element a validation already built for this file, where
   * one did: the element sent now must be that element, so what a plan was
   * checked against is what its apply imports.
   */
  readonly element?: string | undefined;
  /**
   * The complete mapping the command carries for this file, which the fresh
   * reprocess is held to.
   */
  readonly patch: UpstreamMappingPatch & {
    readonly mediaId: number;
    readonly albumId: number;
    readonly releaseId: number;
    readonly trackIds: readonly number[];
  };
}

/** Every candidate of one album an import names, from one source, under one release. */
export interface AlbumGroupRequest {
  readonly albumId: number;
  readonly members: readonly AlbumMemberRequest[];
  /**
   * The album's selected release, and the held tracks of it and of the
   * release the import names with the files backing them, as a plan read them
   * to disclose what the import replaces, where one did (see {@link heldKey}):
   * the library must still hold exactly those when the command is sent.
   */
  readonly held?: string | undefined;
}

/** A held-track reading as one comparable value, ordered by track. */
export function heldKey(reading: HeldTracks): string {
  return JSON.stringify([reading.selected, [...reading.held].sort(([a], [b]) => a - b)]);
}

/** One member of an album import, as its validation found it moments ago. */
export interface ValidatedAlbumMember {
  readonly identity: string;
  /** The element the reprocess was sent, and the command carries, for the file. */
  readonly element: UpstreamBody;
  /** {@link elementDigest} of the element. */
  readonly digest: string;
}

/**
 * A digest of every field of a command row, the file's path and download
 * identifier left out: both are this file's location, which no plan holds,
 * and both are checked apart — the path by the file's identity and the
 * download by its own digest.
 */
function elementDigest(element: UpstreamBody): string {
  const { path: _path, downloadId, ...fields } = element;
  return queryDigest([
    JSON.stringify(fields),
    downloadIdentity(typeof downloadId === "string" ? downloadId : undefined),
  ]);
}

export interface AlbumImportOptions {
  /** An automatic import must still cover exactly this download, without corrections. */
  readonly wholeDownload?: JudgedDownload | undefined;
  /** The sender checks the whole queue after the track walk, just before reprocessing. */
  readonly confirmQueue?: () => Promise<boolean>;
}

export type AlbumValidation =
  | {
      readonly status: "ok";
      readonly members: readonly ValidatedAlbumMember[];
      /** Undefined when the batch can be compared only in its own path context. */
      readonly sourceFiles: readonly string[] | undefined;
      /** Hides what the members' scans knew in the command's messages. */
      readonly redact: MessageRedaction;
    }
  | { readonly status: "refused"; readonly error: ToolError };

export const unstatedTracks =
  "this application's answers do not establish which tracks of this album hold a file, so there is no evidence which files the import replaces";

export const otherArtist = {
  message:
    "this application files this album under another artist than the one these candidates are mapped to",
  remediation:
    "Reprocess a candidate with arr_import_inspect, naming an artist and an album of that artist in mapping.media and mapping.album. Then import the candidates that returns.",
} as const;

export const unlistedRelease =
  "this application does not list the release these files are mapped to for their album; inspect it again";

export const sourcePathRemediation =
  "Select each file once, rename ambiguous source paths and scan again, or import the files manually.";

/**
 * Portable paths use the same conservative comparison as artist folders.
 * UNC names are comparable within one share only. Never assume a share
 * is disjoint from a rooted path, a mapped drive or another share.
 */
function albumSources(
  rows: Iterable<{ row: UpstreamCandidate; path: string }>,
): readonly string[] | "exclusive" | "ambiguous" {
  const keys = new Set<string>();
  let portable = true;
  let volume: string | undefined;
  for (const { row, path } of rows) {
    // Never send a truncated name or the scan's relative fallback.
    if (path !== row.path || /[\\/]\.{0,2}$/u.test(path)) return "ambiguous";
    const normalized = path.replaceAll("\\", "/");
    let root = "";
    let prefix = folderPrefix(path);
    if (prefix === undefined) {
      portable = false;
      if (normalized.startsWith("//")) {
        const [server, share, ...rest] = normalized.slice(2).split("/");
        if (
          !server ||
          !share ||
          !rest.length ||
          [server, share].some((part) => part === "." || part === "..")
        ) {
          return "ambiguous";
        }
        const authority = folderPrefix(`/${server}/${share}`);
        if (authority === undefined) return "ambiguous";
        root = authority;
        prefix = folderPrefix(`/${rest.join("/")}`);
      } else if (path.startsWith("\\")) {
        // A current-volume path can also name a drive-qualified file.
        prefix = folderPrefix(normalized);
      } else if (path.startsWith("/") && !path.includes("\\")) {
        // A POSIX filename may contain a colon. A rooted Windows path
        // can name a stream of the same file, so compare the base names
        // and mask Windows punctuation only for this batch.
        if (path.startsWith("/??/") || /::|:(?:\/|$)/u.test(path)) return "ambiguous";
        const stream = path.indexOf(":", path.lastIndexOf("/") + 1);
        const masked = path.replace(/[?:*<>|"]/gu, "_");
        prefix = folderPrefix(masked);
        if (prefix !== undefined && stream >= 0) {
          const base = masked.slice(0, stream);
          if (/\/\.{0,2}$/u.test(base)) return "ambiguous";
          prefix = folderPrefix(base);
        }
      }
    }
    if (prefix === undefined || (volume !== undefined && volume !== root)) return "ambiguous";
    volume = root;
    const key = fileIdentity(prefix);
    if (keys.has(key)) return "ambiguous";
    keys.add(key);
  }
  return portable ? [...keys] : "exclusive";
}

function refusal(
  application: MediaApplication,
  code: "stale_reference" | "conflict" | "upstream_rejection" | "invalid_input",
  message: string,
  remediation?: string,
): AlbumValidation {
  return {
    status: "refused",
    error: createToolError({
      code,
      message: `${application}: ${message}`,
      application,
      remediation,
    }),
  };
}

/** One re-scan per origin answers every member drawn from it. */
function originKey(origin: CandidateOrigin): string {
  return JSON.stringify([
    origin.sourceKind,
    origin.queueItemId ?? null,
    origin.scanMediaId ?? null,
    origin.mediaId ?? null,
  ]);
}

/**
 * One file's element, sent identically in the reprocess that validates it and
 * in the command that imports it: the assembly every manual-import request
 * uses, with the indexer flags the scan reported.
 */
function albumElement(
  context: ImportScanContext,
  row: UpstreamCandidate,
  path: string,
  patch: UpstreamMappingPatch,
): UpstreamBody {
  const flags = count(typeof row.indexerFlags === "number" ? row.indexerFlags : undefined);
  return {
    ...importFileFields(context, row, path, patch),
    ...(flags === undefined ? {} : { indexerFlags: flags }),
  };
}

/**
 * The track ids an answered row names, in the order it names them; a track
 * named without an id stays in its place, so it never compares equal to one
 * the command sends.
 */
function answeredTracks(row: UpstreamCandidate): readonly (number | undefined)[] {
  return (row.tracks ?? []).map((track) => count(track.id));
}

/**
 * Whether the reprocess returned, for one row, exactly the mapping the command
 * names: the same artist, album, and release, and the same tracks element for
 * element.
 */
function mappingMatches(element: UpstreamBody, answered: UpstreamCandidate): boolean {
  const sent = Array.isArray(element.trackIds) ? element.trackIds : [];
  const tracks = answeredTracks(answered);
  return (
    element.artistId === count(answered.artist?.id) &&
    element.albumId === count(answered.album?.id) &&
    element.albumReleaseId === count(answered.albumReleaseId) &&
    sent.length === tracks.length &&
    sent.every((id, index) => id === tracks[index])
  );
}

/** Refuse any drift from the held tracks the caller checked, or an answer that leaves them out. */
async function heldTracksChanged(
  client: UpstreamClient,
  application: MediaApplication,
  group: AlbumGroupRequest,
  recheckSelection: boolean,
): Promise<AlbumValidation | undefined> {
  const [named] = group.members;
  if (group.held !== undefined && named !== undefined) {
    const held = await readHeldTracks(
      client,
      application,
      group.albumId,
      named.patch.mediaId,
      named.patch.releaseId,
      group.members.flatMap((member) => member.patch.trackIds),
      recheckSelection,
    );
    if (held.status === "unstated") {
      return {
        status: "refused",
        error: operatorConflict({ application }, "tracks", unstatedTracks),
      };
    }
    if (held.status === "other_artist") {
      return refusal(application, "conflict", otherArtist.message, otherArtist.remediation);
    }
    if (held.status === "unlisted_release") {
      return refusal(application, "stale_reference", unlistedRelease);
    }
    if (held.status !== "ok" || heldKey(held.reading) !== group.held) {
      return refusal(
        application,
        "stale_reference",
        "the tracks of this album the library holds a file for changed since this import was validated; plan it again",
      );
    }
  }
  return undefined;
}

/**
 * Everything an album import is checked against before its command is sent,
 * sending nothing but the reprocess each album needs.
 *
 * Each origin is re-scanned once. A scan that holds more rows than the scan
 * limit reads cannot show an album whole, and a candidate of a selected file's
 * album that the selection does not name means the album is no longer the
 * group that was selected; either refuses. Each member's file must still be
 * there, from the download it was inspected from. Each album's complete group
 * is then reprocessed with exactly the elements the command will carry; the
 * context rows of the answer are set aside, and any rejection, any row that
 * states no rejection list, or any row whose tracks or release differ from what
 * is sent, refuses.
 */
export async function validateAlbumImport(
  client: UpstreamClient,
  application: MediaApplication,
  groups: readonly AlbumGroupRequest[],
  options: AlbumImportOptions = {},
): Promise<AlbumValidation> {
  if (mediaApplicationProfiles[application].importUnit !== "album") {
    throw new UnservedOperationError(application, "an album manual import");
  }
  const guard = groupGuard(groups);
  if (guard !== undefined) {
    return refusal(application, "invalid_input", guard);
  }
  const members = groups.flatMap((group) => group.members);
  const named = new Set(members.map((member) => member.identity));
  if (named.size !== members.length) {
    return refusal(
      application,
      "invalid_input",
      "the same file is named more than once",
      sourcePathRemediation,
    );
  }
  const byOrigin = new Map<string, { origin: CandidateOrigin; identities: Set<string> }>();
  for (const member of members) {
    const key = originKey(member.origin);
    const entry = byOrigin.get(key) ?? { origin: member.origin, identities: new Set<string>() };
    entry.identities.add(member.identity);
    byOrigin.set(key, entry);
  }

  const recovered = new Map<
    string,
    {
      context: ImportScanContext;
      row: UpstreamCandidate;
      path: string;
    }
  >();
  for (const [key, entry] of byOrigin) {
    const found = await recoverCandidateRows(
      client,
      application,
      entry.origin,
      entry.identities,
      options.wholeDownload,
    );
    if (found.status !== "ok") {
      return { status: "refused", error: found.error };
    }
    const changed = albumChanged(
      application,
      found,
      named,
      entry.identities,
      groups
        .filter((group) => group.members.some((member) => originKey(member.origin) === key))
        .map((group) => group.albumId),
    );
    if (changed !== undefined) {
      return { status: "refused", error: changed };
    }
    if (
      options.wholeDownload !== undefined &&
      (found.pathless.size > 0 || [...found.candidates.keys()].some((id) => !named.has(id)))
    ) {
      return refusal(
        application,
        "stale_reference",
        "this download now holds a file the import does not name; inspect it again",
      );
    }
    for (const identity of entry.identities) {
      const match = found.rows.get(identity);
      if (match === undefined) {
        return refusal(
          application,
          "stale_reference",
          "a file of this album is no longer where it was inspected; inspect it again",
        );
      }
      recovered.set(`${key}|${identity}`, { context: found.context, ...match });
    }
  }

  const sources = albumSources(recovered.values());
  if (sources === "ambiguous") {
    return refusal(
      application,
      "conflict",
      "the scan cannot identify distinct source paths safely",
      sourcePathRemediation,
    );
  }
  const validated: ValidatedAlbumMember[] = [];
  for (const group of groups) {
    const prepared: ValidatedAlbumMember[] = [];
    for (const member of group.members) {
      const found = recovered.get(`${originKey(member.origin)}|${member.identity}`);
      if (found === undefined) {
        throw new Error("a recovered album member went missing");
      }
      // A file refiled under another download since it was inspected comes
      // from another source than the one its album was checked for.
      if (downloadIdentity(found.context.downloadId) !== member.downloadIdentity) {
        return refusal(
          application,
          "stale_reference",
          "a file of this album no longer comes from the download it was inspected from; inspect it again",
        );
      }
      const fresh = mapCandidate(found.context, found.row, client.carriesConfiguredKey)?.context;
      if (fresh?.existingFileId !== undefined) {
        return refusal(
          application,
          "invalid_input",
          "a file of this album is now one the library holds; change it through the library-file workflow rather than importing it again",
        );
      }
      // The scan's own quality and release group, wherever no correction
      // replaces them, are what the file was inspected with, or it is not
      // the file that was.
      const size = fresh?.sizeBytes;
      const drifted =
        (size !== undefined && size !== member.sizeBytes) ||
        JSON.stringify(fresh?.revision ?? null) !== JSON.stringify(member.revision ?? null) ||
        (member.patch.quality === undefined &&
          fresh?.selected?.quality !== member.inspected?.quality) ||
        (member.patch.releaseGroup === undefined &&
          fresh?.selected?.releaseGroup !== member.inspected?.releaseGroup);
      if (drifted) {
        return refusal(
          application,
          "stale_reference",
          "a file of this album changed since it was inspected; inspect it again",
        );
      }
      if (size === undefined && member.sizeBytes !== undefined) {
        return {
          status: "refused",
          error: operatorConflict(
            { application },
            "size",
            "this application no longer reports a size for one of these files, so there is no evidence it is the file that was inspected",
          ),
        };
      }
      const element = albumElement(found.context, found.row, found.path, member.patch);
      // Automatic imports cannot correct a file whose fresh scan now
      // rejects it or maps it differently, even if a reprocess would accept
      // the original mapping as a correction.
      if (
        options.wholeDownload !== undefined &&
        (!fresh?.importable || !mappingMatches(element, found.row))
      ) {
        return refusal(
          application,
          "stale_reference",
          "a file of this download changed since it was checked",
        );
      }
      const digest = elementDigest(element);
      if (member.element !== undefined && member.element !== digest) {
        return refusal(
          application,
          "conflict",
          "a file of this album changed since this import was validated; plan it again",
        );
      }
      prepared.push({ identity: member.identity, element, digest });
    }

    // For an automatic import the reprocess must be the last request
    // before dispatch. The walk of the releases can take many requests.
    if (options.wholeDownload !== undefined) {
      const changed = await heldTracksChanged(client, application, group, true);
      if (changed !== undefined) {
        return changed;
      }
      if (options.confirmQueue !== undefined && !(await options.confirmQueue())) {
        return refusal(
          application,
          "stale_reference",
          "the download changed while its files were checked",
        );
      }
    }

    const answered = parseUpstream(
      candidateRowsSchema,
      await client.post(
        manualImportRoute,
        prepared.map((member) => member.element),
      ),
      application,
      manualImportRoute,
    ).filter((row) => !isContextRow(row));
    if (options.wholeDownload !== undefined && answered.length !== prepared.length) {
      return refusal(
        application,
        "stale_reference",
        "the application validated a different set of files",
      );
    }
    for (const { element } of prepared) {
      const row = answered.find((candidate) => candidate.path === element.path);
      if (row === undefined) {
        return refusal(
          application,
          "stale_reference",
          "the application did not validate every file of this album; inspect it again",
        );
      }
      // Lidarr 3.1.6.5079 writes the list on every row, empty where there is
      // nothing to reject, so a row without one has not been accepted.
      if (row.rejections === undefined || row.rejections === null) {
        return refusal(
          application,
          "upstream_rejection",
          "this application did not say whether it rejects a file of this album; inspect it again",
        );
      }
      if (row.rejections.length > 0) {
        return refusal(
          application,
          "upstream_rejection",
          "this application will not import this album as mapped; inspect it again for its rejections",
        );
      }
      if (!mappingMatches(element, row)) {
        return refusal(
          application,
          "conflict",
          "the tracks or release the application validated for this album differ from the ones the import would send; inspect it again",
        );
      }
    }
    // Explicit imports retain their plan's last check, after reprocessing.
    if (options.wholeDownload === undefined) {
      const changed = await heldTracksChanged(client, application, group, false);
      if (changed !== undefined) {
        return changed;
      }
    }
    validated.push(...prepared);
  }
  return {
    status: "ok",
    members: validated,
    sourceFiles: sources === "exclusive" ? undefined : sources,
    redact: literalRedaction(
      [...recovered.values()].flatMap(({ context, row }) => knownLiterals(context, row)),
    ),
  };
}

/**
 * Why a submission's groups cannot be one album import: each group one album,
 * named once, its members each naming that album, one artist, one release,
 * and one source — a tracked file carrying the download it came from — and no
 * file named twice. Every caller of the sender is held to it.
 */
function groupGuard(groups: readonly AlbumGroupRequest[]): string | undefined {
  if (groups.length === 0) {
    return "an import names no album";
  }
  if (new Set(groups.map((group) => group.albumId)).size !== groups.length) {
    return "an album is named as more than one group";
  }
  for (const group of groups) {
    const one = (value: (member: AlbumMemberRequest) => unknown) =>
      new Set(group.members.map((member) => JSON.stringify(value(member) ?? null))).size === 1;
    const sourced = group.members.every(
      (member) =>
        (member.origin.sourceKind === "tracked_download") ===
        (member.downloadIdentity !== undefined),
    );
    if (
      group.members.length === 0 ||
      !sourced ||
      !group.members.every((member) => member.patch.albumId === group.albumId) ||
      !one((member) => member.patch.mediaId) ||
      !one((member) => member.patch.releaseId) ||
      !one((member) => member.downloadIdentity ?? member.origin.sourceKind)
    ) {
      return "the files of an album must name that album, one artist, one release, and one source";
    }
  }
  return undefined;
}

export type AlbumSubmission =
  | { readonly status: "ok"; readonly command: StartedCommand }
  /**
   * Refused, or failed before the command was sent: nothing was. `failed` is
   * set where a request failed — a timeout, an unreadable answer — rather than
   * the validation refusing what it read.
   */
  | { readonly status: "unattempted"; readonly error: ToolError; readonly failed?: true };

/**
 * Submits one `ManualImport` of whole albums, after validating each exactly
 * as it is sent; any refusal sends nothing. This is the only function that
 * sends a `ManualImport` to an application that imports by album, and the
 * command, like every row of it, carries `replaceExistingFiles: false`.
 */
export async function submitAlbumImport(
  client: UpstreamClient,
  application: MediaApplication,
  groups: readonly AlbumGroupRequest[],
  importMode: ImportMode,
  options?: {
    readonly onDispatch: () => void;
    readonly onReply: () => void;
  } & (
    | { readonly wholeDownload: JudgedDownload; readonly confirmQueue: () => Promise<boolean> }
    | { readonly wholeDownload?: never; readonly confirmQueue?: never }
  ),
): Promise<AlbumSubmission> {
  // Whatever stops the validation — a refusal, a timeout, an unreadable
  // answer — stops it before the command, so nothing was sent.
  let validated: AlbumValidation;
  try {
    validated = await validateAlbumImport(client, application, groups, options);
  } catch (error) {
    return {
      status: "unattempted",
      error: toolErrorForThrown(error, application, "server_composed"),
      failed: true,
    };
  }
  if (validated.status !== "ok") {
    return { status: "unattempted", error: validated.error };
  }
  const route = "command";
  const command = mediaApplicationProfiles[application].importCommand(
    validated.members.map((member) => member.element),
    importMode,
  );
  options?.onDispatch();
  let response: unknown;
  try {
    response = await client.post(route, command);
  } catch (error) {
    // Only an unreadable success counts as a reply. A proxy can send any
    // 5xx, including 500, while the POST is still in flight at the instance.
    if (isUpstreamError(error) && error.kind === "unexpected-response") {
      const { status } = error;
      if (status !== undefined && status >= 200 && status < 300) {
        options?.onReply();
      }
    }
    throw error;
  }
  options?.onReply();
  const accepted = readAcceptedCommand(
    response,
    application,
    route,
    client.carriesConfiguredKey,
    validated.redact,
  );
  // Neither a missing record at an invalid id nor the end of a different
  // command would say anything about this import. Treat either as a lost answer.
  if (
    !isRecordIdentifier(Number(accepted.upstreamId)) ||
    !matchesCommandName(response, manualImportCommandName)
  ) {
    throw new UpstreamError("unexpected-response", { application, operation: route });
  }
  return {
    status: "ok",
    command: {
      upstreamId: accepted.upstreamId,
      // The project's own constant, never the instance's echo of it.
      name: manualImportCommandName,
      observation: accepted.observation,
      message: accepted.message,
      redact: validated.redact,
    },
  };
}

const heldTrackSchema = z.object({
  id: upstreamId,
  hasFile: z.unknown().optional(),
  trackFileId: optionalUpstreamId,
});

const albumReleasesSchema = z.object({
  id: upstreamId,
  artistId: upstreamId,
  releases: z.array(z.object({ id: upstreamId, monitored: z.unknown().optional() })).nullish(),
});

/** The most releases of one album whose track files an import reads. */
export const maxAlbumReleases = 25;

/** Which tracks of an album hold a file, around an import naming one release. */
export interface HeldTracks {
  /** The release the album has selected now, which the import may switch from. */
  readonly selected: number;
  /** Each held track of every release the album lists, with its file. */
  readonly held: ReadonlyMap<number, number>;
  /** The held tracks of the selected release, where the import names another. */
  readonly switched: readonly number[];
}

/** The one release an album selects, where every release says plainly whether it is. */
function selectedRelease<T extends { readonly monitored?: unknown }>(
  releases: readonly T[],
): T | undefined {
  const selected = releases.filter((release) => release.monitored === true);
  return selected.length === 1 &&
    releases.every((release) => typeof release.monitored === "boolean")
    ? selected[0]
    : undefined;
}

/** What reading an album's held tracks established, or why it could not. */
export type HeldTracksReading =
  | { readonly status: "ok"; readonly reading: HeldTracks }
  /**
   * `unstated`: an answer leaves out what the reading rests on. `other_artist`:
   * the album is not one of the artist the import names. `unlisted_release`:
   * the album does not list the release the import names.
   */
  | {
      readonly status:
        | "unstated"
        | "unknown"
        | "too_many_releases"
        | "other_artist"
        | "unlisted_release";
    };

/**
 * The tracks of one album the library already holds a file for, each with the
 * file backing it, on every release the album lists.
 *
 * A track read by its album is only ever one of the selected release's —
 * Lidarr 3.1.6.5079's `TrackRepository.GetTracksByAlbum` joins the monitored
 * release — so each release is read by its own id, which `TrackController`
 * answers through `GetTracksByRelease`, monitored or not. Every release is
 * read because an import replaces the file of any track it maps a file to
 * that already has one — `replaceExistingFiles: false` keeps only the album's
 * other files — and with it every track that file backs, and a release switch
 * leaves the old release's tracks linked to their files. An album of more
 * than {@link maxAlbumReleases} releases is not read. An album with a release
 * that does not say plainly whether it is selected, a track that does not say
 * plainly whether it has a file, a held one that names no file, or a track the
 * import maps that its release does not list leaves the answer unstated, and so
 * does an album that does not name exactly one selected release. An answer
 * about another album, and releases that change while they are read, leave it
 * unknown.
 */
export async function readHeldTracks(
  client: UpstreamClient,
  application: MediaApplication,
  albumId: number,
  mediaId: number,
  releaseId: number,
  mapped: readonly number[],
  recheckSelection = false,
): Promise<HeldTracksReading> {
  const profile = mediaApplicationProfiles[application];
  const albumLevel = levelOf(profile, "album");
  const track = levelOf(profile, "track");
  if (albumLevel === undefined || track === undefined) {
    throw new UnservedOperationError(application, "reading an album's tracks");
  }
  const route = `${albumLevel.route}/${String(albumId)}`;
  // A moved album is outside the artist reservation even if its tracks still match.
  const readReleases = async () => {
    const record = parseUpstream(albumReleasesSchema, await client.get(route), application, route);
    if (record.id !== albumId) {
      return { status: "unknown" } as const;
    }
    if (record.artistId !== mediaId) {
      return { status: "other_artist" } as const;
    }
    const listed = record.releases ?? [];
    if (listed.length > maxAlbumReleases) {
      return { status: "too_many_releases" } as const;
    }
    // Every release must say whether it is selected before one can be called
    // the only one that is.
    const current = selectedRelease(listed);
    return current === undefined
      ? ({ status: "unstated" } as const)
      : ({ status: "listed", listed, current } as const);
  };
  const album = await readReleases();
  if (album.status !== "listed") {
    return album;
  }
  const { listed, current } = album;
  if (!listed.some((release) => release.id === releaseId)) {
    return { status: "unlisted_release" };
  }
  const held = new Map<number, number>();
  const switched: number[] = [];
  for (const release of listed) {
    const tracks = parseUpstream(
      z.array(heldTrackSchema),
      await client.get(track.route, { albumReleaseId: release.id }),
      application,
      track.route,
    );
    if (
      release.id === releaseId &&
      !mapped.every((id) => tracks.some((entry) => entry.id === id))
    ) {
      return { status: "unstated" };
    }
    for (const entry of tracks) {
      const file = count(entry.trackFileId);
      if (typeof entry.hasFile !== "boolean" || (entry.hasFile && (file ?? 0) <= 0)) {
        return { status: "unstated" };
      }
      if (entry.hasFile && file !== undefined) {
        held.set(entry.id, file);
        if (release.id === current.id && release.id !== releaseId) {
          switched.push(entry.id);
        }
      }
    }
  }
  if (recheckSelection) {
    // Re-read the selection and the set of releases. An added release
    // would also mean the track walk above was no longer complete.
    const again = await readReleases();
    if (again.status !== "listed") {
      return again;
    }
    const after = again.listed;
    const before = new Map(listed.map(({ id, monitored }) => [id, monitored]));
    if (after.length !== listed.length || before.size !== listed.length) {
      return { status: "unknown" };
    }
    for (const { id, monitored } of after) {
      if (!before.has(id) || before.get(id) !== monitored) {
        return { status: "unknown" };
      }
      before.delete(id);
    }
  }
  return {
    status: "ok",
    reading: { selected: current.id, held, switched: switched.sort((a, b) => a - b) },
  };
}
