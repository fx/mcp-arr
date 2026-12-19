import { z } from "zod";
import type { UpstreamBody, UpstreamClient } from "../../http/client.js";
import { createToolError, type ToolError } from "../../tools/errors.js";
import { readAcceptedCommand, type StartedCommand } from "../acquisition/commands.js";
import { downloadIdentity } from "../activity/parse.js";
import type { MediaApplication } from "../library/model.js";
import { queryDigest } from "../library/paging.js";
import { count, flag, parseUpstream, upstreamFlag, upstreamId } from "../library/parse.js";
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
  type ImportScanContext,
  importFileFields,
  isContextRow,
  manualImportRoute,
  mapAlbumCandidates,
  maxAlbumGroupMembers,
  recoverCandidateRows,
  summarizeAlbumGroups,
  type UpstreamCandidate,
  type UpstreamMappingPatch,
} from "./candidates.js";
import type { ImportMode } from "./execute.js";
import type { ImportAlbumGroup, ImportCandidate, ImportContextRow } from "./model.js";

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

function refused(
  application: MediaApplication,
  code: "stale_reference" | "invalid_input",
  message: string,
): AlbumReprocessResult {
  return {
    status: code === "stale_reference" ? "absent" : "refused",
    error: createToolError({ code, message: `${application}: ${message}`, application }),
  };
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
  // field the answer does not state keeps what the scan reported.
  const decided = answered.map((row) => {
    const scanned = members.find((member) => member.path === row.path);
    return isContextRow(row) || scanned === undefined ? row : decidedAlbumRow(scanned.row, row);
  });
  const candidates = mapAlbumCandidates(found.context, decided);
  const context = contextRows(found.context, decided);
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
  const { path: _path, downloadId: _downloadId, ...fields } = element;
  return queryDigest([JSON.stringify(fields)]);
}

export type AlbumValidation =
  | { readonly status: "ok"; readonly members: readonly ValidatedAlbumMember[] }
  | { readonly status: "refused"; readonly error: ToolError };

function refusal(
  application: MediaApplication,
  code: "stale_reference" | "conflict" | "upstream_rejection",
  message: string,
): AlbumValidation {
  return {
    status: "refused",
    error: createToolError({ code, message: `${application}: ${message}`, application }),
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

/** The track ids an answered row names, in the order it names them. */
function answeredTracks(row: UpstreamCandidate): readonly number[] {
  return (row.tracks ?? []).flatMap((track) => {
    const id = count(track.id);
    return id === undefined ? [] : [id];
  });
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
 * context rows of the answer are set aside, and any rejection, or any row whose
 * tracks or release differ from what is sent, refuses.
 */
export async function validateAlbumImport(
  client: UpstreamClient,
  application: MediaApplication,
  groups: readonly AlbumGroupRequest[],
): Promise<AlbumValidation> {
  if (mediaApplicationProfiles[application].importUnit !== "album") {
    throw new UnservedOperationError(application, "an album manual import");
  }
  const members = groups.flatMap((group) => group.members);
  const named = new Set(members.map((member) => member.identity));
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
    const found = await recoverCandidateRows(client, application, entry.origin, entry.identities);
    if (found.status !== "ok") {
      return { status: "refused", error: found.error };
    }
    if (found.cut) {
      return refusal(
        application,
        "conflict",
        "this download or folder holds more files than one scan reads, so an album of it cannot be shown whole; import it from the application itself",
      );
    }
    // The albums of this origin's selected files, both as the scan maps them
    // and as the command will name them after any correction.
    const albums = new Set<number | undefined>([
      ...[...entry.identities].map((identity) => found.candidates.get(identity)),
      ...groups
        .filter((group) => group.members.some((member) => originKey(member.origin) === key))
        .map((group) => group.albumId),
    ]);
    for (const [identity, album] of found.candidates) {
      if (albums.has(album) && !named.has(identity)) {
        return refusal(
          application,
          "stale_reference",
          "a file of this album that the selection does not name is now there; inspect it again",
        );
      }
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
      if (
        member.downloadIdentity !== undefined &&
        downloadIdentity(found.context.downloadId) !== member.downloadIdentity
      ) {
        return refusal(
          application,
          "stale_reference",
          "a file of this album no longer comes from the download it was inspected from; inspect it again",
        );
      }
      const element = albumElement(found.context, found.row, found.path, member.patch);
      const digest = elementDigest(element);
      if (count(found.row.size) !== member.sizeBytes) {
        return refusal(
          application,
          "stale_reference",
          "a file of this album changed since it was inspected (size); inspect it again",
        );
      }
      if (member.element !== undefined && member.element !== digest) {
        return refusal(
          application,
          "conflict",
          "a file of this album changed since this import was validated; plan it again",
        );
      }
      prepared.push({ identity: member.identity, element, digest });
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
    for (const { element } of prepared) {
      const row = answered.find((candidate) => candidate.path === element.path);
      if (row === undefined) {
        return refusal(
          application,
          "stale_reference",
          "the application did not validate every file of this album; inspect it again",
        );
      }
      if ((row.rejections ?? []).length > 0) {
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
    validated.push(...prepared);
  }
  return { status: "ok", members: validated };
}

export type AlbumSubmission =
  | { readonly status: "ok"; readonly command: StartedCommand }
  | { readonly status: "refused"; readonly error: ToolError };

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
): Promise<AlbumSubmission> {
  const validated = await validateAlbumImport(client, application, groups);
  if (validated.status !== "ok") {
    return validated;
  }
  const route = "command";
  const accepted = readAcceptedCommand(
    await client.post(
      route,
      mediaApplicationProfiles[application].importCommand(
        validated.members.map((member) => member.element),
        importMode,
      ),
    ),
    application,
    route,
  );
  return {
    status: "ok",
    command: {
      upstreamId: accepted.upstreamId,
      // The project's own constant, never the instance's echo of it.
      name: manualImportCommandName,
      observation: accepted.observation,
      message: accepted.message,
    },
  };
}

const heldTrackSchema = z.object({ id: upstreamId, hasFile: upstreamFlag });

/**
 * The tracks of one album the library already holds a file for, by the
 * library's own track records. An import replaces the file of any track it
 * maps a file to that already has one — `replaceExistingFiles: false` keeps
 * only the album's other files — so a plan reads which, and says so.
 */
export async function readHeldTracks(
  client: UpstreamClient,
  application: MediaApplication,
  albumId: number,
): Promise<ReadonlySet<number>> {
  const profile = mediaApplicationProfiles[application];
  const album = levelOf(profile, "album");
  const track = levelOf(profile, "track");
  if (album === undefined || track === undefined) {
    throw new UnservedOperationError(application, "reading an album's tracks");
  }
  const tracks = parseUpstream(
    z.array(heldTrackSchema),
    await client.get(track.route, { [album.field]: albumId }),
    application,
    track.route,
  );
  return new Set(tracks.filter((entry) => flag(entry.hasFile) === true).map((entry) => entry.id));
}
