import { z } from "zod";
import type { UpstreamClient } from "../../http/client.js";
import { type ConfiguredKeyCheck, publishableText } from "../../http/secrets.js";
import { type AdapterPage, type PageWindow, projectPage } from "../library/paging.js";
import { count, parseUpstream, text, upstreamNumber, upstreamText } from "../library/parse.js";
import type { ReleaseCandidate, ReleaseSearchItem } from "./model.js";
import { cacheIdentity, mapReleaseBase, releaseSchema, scrubShownLabel } from "./parse.js";
import type { ReleaseDetailLevel, ReleaseRequestFor } from "./requests.js";

/**
 * The Radarr interactive release-search adapter.
 *
 * It is the Sonarr adapter's counterpart: `GET release` for one movie, mapped
 * through the shared release parsing, with only Radarr's own fields added. No
 * grab path is reachable from this module.
 */

const application = "radarr" as const;

export const radarrReleaseRoutes = { release: "release" } as const;

/**
 * Radarr has reported the matched movie as a single title and as a list across
 * releases, so both are read and normalized into one list; a release that
 * matched several alternate titles keeps all of them.
 */
const radarrReleaseSchema = releaseSchema.extend({
  movieTitles: z.array(upstreamText).nullish(),
  movieTitle: upstreamText,
  year: upstreamNumber,
  edition: upstreamText,
});

type RadarrRelease = z.infer<typeof radarrReleaseSchema>;

function movieTitles(
  record: RadarrRelease,
  withhold: ConfiguredKeyCheck,
): readonly string[] | undefined {
  const titles = [...(record.movieTitles ?? []), record.movieTitle]
    .map((title) => publishableText(title, withhold, text))
    .filter((title) => title !== undefined);
  return titles.length === 0 ? undefined : titles;
}

function mapRelease(
  record: RadarrRelease,
  detail: ReleaseDetailLevel,
  withhold: ConfiguredKeyCheck,
): ReleaseCandidate {
  return {
    ...mapReleaseBase(record, { detail, decided: true, withhold }),
    application,
    radarr: {
      // The matched movie's titles take the key check a release's title takes and
      // are otherwise published as they stand. The edition takes the label rules
      // too: Radarr parsed it out of the indexer's release name, so it is a
      // label of the same provenance as the release group and is scrubbed with
      // it.
      movieTitles: movieTitles(record, withhold),
      year: count(record.year),
      edition: scrubShownLabel(record.edition, [record.guid], withhold),
    },
  };
}

/** Releases Radarr found for one movie. */
export async function searchMovie(
  client: UpstreamClient,
  window: PageWindow,
  request: ReleaseRequestFor<"radarr_movie">,
): Promise<AdapterPage<ReleaseSearchItem>> {
  const route = radarrReleaseRoutes.release;
  const body = await client.get(route, { movieId: request.movieId });
  const releases = parseUpstream(z.array(radarrReleaseSchema), body, application, route);

  return projectPage({
    source: releases,
    window,
    map: (record): ReleaseSearchItem => ({
      release: mapRelease(record, request.detail, client.carriesConfiguredKey),
      identity: cacheIdentity(application, record),
      originalTitle: record.title,
    }),
  });
}
