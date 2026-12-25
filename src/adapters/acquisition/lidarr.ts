import { z } from "zod";
import type { UpstreamClient } from "../../http/client.js";
import type { ConfiguredKeyCheck } from "../../http/secrets.js";
import { type AdapterPage, type PageWindow, projectPage } from "../library/paging.js";
import { flag, parseUpstream, upstreamFlag, upstreamText } from "../library/parse.js";
import { mediaApplicationProfiles } from "../media-application.js";
import type { LidarrReleaseFields, ReleaseCandidate, ReleaseSearchItem } from "./model.js";
import { cacheIdentity, mapReleaseBase, releaseSchema, scrubShownLabel } from "./parse.js";
import type { ReleaseDetailLevel, ReleaseRequestFor } from "./requests.js";

/**
 * The Lidarr interactive release-search adapter.
 *
 * `GET release` with an album or an artist asks Lidarr to search its indexers
 * for that album, or for every monitored album of that artist, and answers with
 * the releases and Lidarr's decision about each. With neither it is an RSS
 * fetch of whatever the indexers published lately, so both entry points below
 * always name their target and nothing here can send the bare route. No grab
 * path is reachable from this module.
 *
 * Lidarr writes three things differently from the other two applications, and
 * each is read rather than assumed: its protocol is the class name of the
 * protocol, mapped through its profile; its indexer flags are a bitfield, named
 * through its own `indexerflag` route; and its results name no library record,
 * so each is associated with the album or artist the search was for.
 */

const application = "lidarr" as const;

export const lidarrReleaseRoutes = { release: "release", indexerFlag: "indexerflag" } as const;

const lidarrReleaseSchema = releaseSchema.extend({
  artistName: upstreamText,
  albumTitle: upstreamText,
  discography: upstreamFlag,
});

type LidarrRelease = z.infer<typeof lidarrReleaseSchema>;

const indexerFlagSchema = z.object({ id: z.number().int(), name: upstreamText });

/**
 * The flag each bit of a release's indexer flags stands for, as this instance
 * names it.
 *
 * Read from the instance rather than written here: the bit-to-name mapping is
 * Lidarr's own enum, and its `indexerflag` route is where it states it. A bit
 * the route does not name is not decoded, so an unnamed flag is left out rather
 * than guessed at.
 */
async function readIndexerFlags(client: UpstreamClient): Promise<ReadonlyMap<number, string>> {
  const route = lidarrReleaseRoutes.indexerFlag;
  const flags = parseUpstream(
    z.array(indexerFlagSchema),
    await client.get(route),
    application,
    route,
  );
  const named = new Map<number, string>();
  for (const entry of flags) {
    const name = entry.name ?? undefined;
    // Only a single positive bit names one flag; zero is "no flags".
    if (name !== undefined && entry.id > 0 && Number.isSafeInteger(entry.id)) {
      named.set(entry.id, name);
    }
  }
  return named;
}

/** Whether a release's flags set any bit at all. */
function setsFlags(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** The names of the bits a release's flags set, in the order the instance lists them. */
function flagNames(value: unknown, named: ReadonlyMap<number, string>): readonly string[] {
  if (!setsFlags(value)) {
    return [];
  }
  return [...named].filter(([bit]) => (value & bit) === bit).map(([, name]) => name);
}

function mapRelease(
  record: LidarrRelease,
  detail: ReleaseDetailLevel,
  searched: LidarrReleaseFields["searched"],
  named: ReadonlyMap<number, string>,
  withhold: ConfiguredKeyCheck,
): ReleaseCandidate {
  return {
    ...mapReleaseBase(
      { ...record, indexerFlags: flagNames(record.indexerFlags, named) },
      {
        detail,
        decided: true,
        withhold,
        protocols: mediaApplicationProfiles.lidarr.activity.protocols,
      },
    ),
    application,
    lidarr: {
      searched,
      // Parsed out of the indexer's release name, so they are labels of the
      // same provenance as the release group and are scrubbed with it.
      artistName: scrubShownLabel(record.artistName, [record.guid], withhold),
      albumTitle: scrubShownLabel(record.albumTitle, [record.guid], withhold),
      discography: flag(record.discography),
    },
  };
}

async function search(
  client: UpstreamClient,
  window: PageWindow,
  detail: ReleaseDetailLevel,
  searched: LidarrReleaseFields["searched"],
  query: { readonly albumId: number } | { readonly artistId: number },
): Promise<AdapterPage<ReleaseSearchItem>> {
  const route = lidarrReleaseRoutes.release;
  const body = await client.get(route, query);
  const releases = parseUpstream(z.array(lidarrReleaseSchema), body, application, route);
  // Named only where a caller asked for the flags and a release sets one, so a
  // summary search costs the one request it always did.
  const named =
    detail === "full" && releases.some((record) => setsFlags(record.indexerFlags))
      ? await readIndexerFlags(client)
      : new Map<number, string>();

  return projectPage({
    source: releases,
    window,
    map: (record): ReleaseSearchItem => ({
      release: mapRelease(record, detail, searched, named, client.carriesConfiguredKey),
      identity: cacheIdentity(application, record),
      originalTitle: record.title,
    }),
  });
}

/** Releases Lidarr found for one album, whether or not it is monitored. */
export function searchAlbum(
  client: UpstreamClient,
  window: PageWindow,
  request: ReleaseRequestFor<"lidarr_album">,
): Promise<AdapterPage<ReleaseSearchItem>> {
  return search(client, window, request.detail, "album", { albumId: request.albumId });
}

/** Releases Lidarr found for an artist's monitored albums, discographies included. */
export function searchArtist(
  client: UpstreamClient,
  window: PageWindow,
  request: ReleaseRequestFor<"lidarr_artist">,
): Promise<AdapterPage<ReleaseSearchItem>> {
  return search(client, window, request.detail, "artist", { artistId: request.artistId });
}
