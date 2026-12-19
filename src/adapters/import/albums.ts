import type { UpstreamClient } from "../../http/client.js";
import { createToolError, type ToolError } from "../../tools/errors.js";
import type { MediaApplication } from "../library/model.js";
import { parseUpstream } from "../library/parse.js";
import { levelOf, mediaApplicationProfiles } from "../media-application.js";
import { UnservedOperationError } from "../unserved.js";
import {
  type CandidateOrigin,
  candidateRowsSchema,
  contextRows,
  decidedAlbumRow,
  importFileFields,
  isContextRow,
  manualImportRoute,
  mapAlbumCandidates,
  maxAlbumGroupMembers,
  recoverCandidateRows,
  summarizeAlbumGroups,
  type UpstreamMappingPatch,
} from "./candidates.js";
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
  const candidates = mapAlbumCandidates(found.context, decided, client.carriesConfiguredKey);
  const context = contextRows(found.context, decided, client.carriesConfiguredKey);
  return {
    status: "ok",
    candidates,
    context,
    albums: summarizeAlbumGroups(candidates, context),
  };
}
