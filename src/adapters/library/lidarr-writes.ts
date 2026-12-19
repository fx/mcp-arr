import { z } from "zod";
import type { UpstreamClient } from "../../http/client.js";
import type { UpstreamResource } from "./changes.js";
import { lidarrRoutes } from "./lidarr.js";
import type { MediaApplication } from "./model.js";
import { parseUpstream, upstreamId } from "./parse.js";

/**
 * The Lidarr library writes that have no Sonarr or Radarr shape to share: the
 * monitoring of several albums, set in one request.
 *
 * Nothing here decides whether a write may run. The tool layer has already
 * read every album and refused an artist whose own add is still being applied;
 * this module only names the route and reads back what the request did.
 */

export const lidarrWriteRoutes = {
  /** Sets the monitoring of several albums in one request. */
  albumMonitor: "album/monitor",
} as const;

const albumRecordSchema = z.looseObject({ id: upstreamId, monitored: z.boolean() });

/**
 * Re-reads the named albums in one request, bounded by naming them, so a
 * monitoring change that names several reports each one's own outcome.
 *
 * The answer has to account for every album named, each with its monitored
 * flag: one that leaves an album out, or does not say whether it is
 * monitored, establishes nothing about it, and is refused as an answer this
 * server cannot read rather than taken as the album being unchanged.
 */
export async function readAlbums(
  client: UpstreamClient,
  application: MediaApplication,
  ids: readonly number[],
): Promise<readonly UpstreamResource[]> {
  if (ids.length === 0) {
    return [];
  }
  const route = lidarrRoutes.album;
  const body = await client.get(route, { albumIds: [...ids] });
  const complete = z
    .array(albumRecordSchema)
    .refine((records) => ids.every((id) => records.some((record) => record.id === id)));
  return parseUpstream(complete, body, application, route);
}
